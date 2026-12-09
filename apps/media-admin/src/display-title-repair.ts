import { HttpError, json, reconcileHomepageLatestSixStatement, z, type Status } from '@uk-aq-media/core';
import { AI_DISPLAY_TITLE_PREFIX_PUNCTUATION, inspectStoredAiDisplayTitle } from '@uk-aq-media/enrichment';

const PAGE_SIZE = 25;
// ECMAScript trim whitespace, including forbidden controls so invalid candidates can be reported.
const PREFIX_WHITESPACE = '\t\n\v\f\r \u00a0\u1680' +
  '\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a' +
  '\u2028\u2029\u202f\u205f\u3000\ufeff';
const PREFIX_GLOB = `[${AI_DISPLAY_TITLE_PREFIX_PUNCTUATION}]*`;
const SNAPSHOT_COLUMNS = [
  'id', 'revision', 'updated_at', 'status', 'display_title', 'display_title_origin',
  'ai_title_suggestion', 'ai_title_suggestion_state', 'ai_title_model', 'ai_title_prompt_version',
  'ai_title_attempted_at', 'ai_title_generated_at', 'ai_title_decided_at',
] as const;
const SELECT_ARTICLES = `SELECT ${SNAPSHOT_COLUMNS.join(', ')} FROM media_articles`;
const SNAPSHOT_MATCH = SNAPSHOT_COLUMNS.map(column => `${column} IS ?`).join(' AND ');

type TitleRow = Record<(typeof SNAPSHOT_COLUMNS)[number], string | number | null> & {
  id: number;
  status: Status;
  display_title: string | null;
  display_title_origin: string | null;
  ai_title_suggestion: string | null;
};
type ProposedTitle = { current: string; proposed: string } |
  { current: string; skipped: 'ambiguous_prefix' | 'invalid_title' };

const ApplyBody = z.object({
  articles: z.array(z.object({
    id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    repair_token: z.string().regex(/^[0-9a-f]{64}$/),
  }).strict()).min(1).max(PAGE_SIZE),
}).strict().refine(({ articles }) => new Set(articles.map(article => article.id)).size === articles.length);

function proposeTitle(current: string | null): ProposedTitle | null {
  if (current === null) return null;
  const correction = inspectStoredAiDisplayTitle(current);
  if (!correction) return null;
  return 'title' in correction
    ? { current, proposed: correction.title }
    : { current, skipped: correction.reason };
}

async function proposeRepair(row: TitleRow) {
  const suggestion = proposeTitle(row.ai_title_suggestion);
  const display = row.display_title_origin === 'ai' ? proposeTitle(row.display_title) : null;
  const newSuggestion = suggestion && 'proposed' in suggestion ? suggestion.proposed : null;
  const newDisplay = display && 'proposed' in display ? display.proposed : null;
  const snapshot = SNAPSHOT_COLUMNS.map(column => row[column]);
  let repairToken: string | null = null;
  if (newSuggestion !== null || newDisplay !== null) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(
      JSON.stringify([snapshot, newSuggestion, newDisplay]),
    ));
    repairToken = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  }
  return {
    proposal: { id: row.id, status: row.status, ai_title_suggestion: suggestion,
      display_title: display, repair_token: repairToken },
    newSuggestion, newDisplay, snapshot,
  };
}

export async function previewAiDisplayTitleRepair(db: D1Database, url: URL): Promise<Response> {
  const cursor = url.searchParams.get('after_id') ?? '0';
  const afterId = Number(cursor);
  if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(afterId)) {
    throw new HttpError(400, 'invalid_after_id');
  }
  const { results } = await db.prepare(`${SELECT_ARTICLES}
    WHERE id > ? AND (
      ltrim(ai_title_suggestion, ?) GLOB ?
      OR (display_title_origin = 'ai' AND ltrim(display_title, ?) GLOB ?)
    )
    ORDER BY id LIMIT ?`).bind(afterId, PREFIX_WHITESPACE, PREFIX_GLOB,
      PREFIX_WHITESPACE, PREFIX_GLOB, PAGE_SIZE + 1).all<TitleRow>();
  const page = results.slice(0, PAGE_SIZE);
  const articles = await Promise.all(page.map(async row => (await proposeRepair(row)).proposal));
  const proposed = articles.filter(article => article.repair_token !== null).length;
  return json({
    matched: articles.length, proposed, changed: 0, skipped: articles.length - proposed,
    articles, next_after_id: results.length > PAGE_SIZE ? page.at(-1)?.id ?? null : null,
  });
}

export async function applyAiDisplayTitleRepair(db: D1Database, body: unknown): Promise<Response> {
  const parsed = ApplyBody.safeParse(body);
  if (!parsed.success) throw new HttpError(400, 'invalid_display_title_repair_body');

  const requested = parsed.data.articles;
  const ids = requested.map(article => article.id);
  const { results } = await db.prepare(`${SELECT_ARTICLES}
    WHERE id IN (${ids.map(() => '?').join(', ')})`).bind(...ids).all<TitleRow>();
  const rows = new Map(results.map(row => [row.id, row]));
  const now = new Date().toISOString();
  const updates: D1PreparedStatement[] = [];
  let reconcileHomepage = false;
  for (const article of requested) {
    const row = rows.get(article.id);
    if (!row) continue;
    const { proposal, newSuggestion, newDisplay, snapshot } = await proposeRepair(row);
    if (proposal.repair_token !== article.repair_token) continue;

    // Guard both the reviewed snapshot and edits made after the apply read.
    updates.push(db.prepare(`UPDATE media_articles SET
      ai_title_suggestion = coalesce(?, ai_title_suggestion),
      display_title = CASE WHEN display_title_origin = 'ai'
        THEN coalesce(?, display_title) ELSE display_title END,
      updated_at = ?
      WHERE ${SNAPSHOT_MATCH}
      RETURNING id`).bind(newSuggestion, newDisplay, now, ...snapshot));
    if (newDisplay !== null && row.status === 'approved') reconcileHomepage = true;
  }

  const changedIds = new Set<number>();
  if (updates.length) {
    // Commit visible wording and its homepage generation together so a failed reconciliation
    // cannot leave a repaired title behind under a stale immutable cache key.
    const statements = reconcileHomepage ? [...updates, reconcileHomepageLatestSixStatement(db)] : updates;
    const written = await db.batch<{ id: number }>(statements);
    for (const result of written.slice(0, updates.length)) {
      for (const row of result.results) changedIds.add(row.id);
    }
  }
  return json({
    matched: requested.length, changed: changedIds.size, skipped: requested.length - changedIds.size,
    changed_ids: ids.filter(id => changedIds.has(id)),
    skipped_ids: ids.filter(id => !changedIds.has(id)),
  });
}
