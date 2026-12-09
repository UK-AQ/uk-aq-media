import { HttpError, json, articleRejectionSql, syndicationDifferentReportingSql,
  syndicationStaleReferencesSql, SYNDICATION_NORMALISATION, z } from '@uk-aq-media/core';

const MAX_GROUP_MEMBERS = 2_000;
const ACTION_BATCH = 20;
const SEVEN_DAYS_MS = 7 * 86_400_000;
const Id = z.string().uuid();
const Rationale = z.string().trim().min(1).max(500);
const Preview = z.object({
  keeper_id: z.number().int().positive().nullable(),
  future_rejection: z.boolean(),
  rationale: Rationale,
}).strict();
const Confirm = z.object({ confirm_entire_group: z.literal(true) }).strict();
const Advance = z.object({ after_id: z.number().int().nonnegative() }).strict();
const RuleChange = z.discriminatedUnion('action', [
  z.object({ action: z.literal('cancel'), rule_id: Id, confirm: z.literal(true) }).strict(),
  z.object({ action: z.literal('renew'), rule_id: Id, confirm: z.literal(true), rationale: Rationale,
    expected_state: z.enum(['active', 'expired', 'cancelled']),
    expected_ended_at: z.iso.datetime({ precision: 3 }).nullable() }).strict(),
]);

type Member = [id: number, metadataRevision: number, articleRevision: number, status: string,
  differentReporting: number, domain: string, publishedDay: number | null];
type Operation = {
  id: string; group_id: number; group_revision: number; keeper_id: number | null;
  snapshot_json: string; target_count: number; future_rejection: number; rationale: string;
  actor_type: string; created_at: string; preview_expires_at: string; confirmed_at: string | null;
  completed_at: string | null; rule_expires_at: string | null; after_id: number; committed: number; conflicted: number;
};

const NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
const SNAPSHOT_SQL = `(SELECT json_group_array(json_array(article_id, metadata_revision,
  article_revision, status, different_reporting, publisher_domain, published_day))
  FROM (SELECT article_id, metadata_revision, article_revision, status, different_reporting,
    publisher_domain, julianday(published_at) AS published_day
    FROM media_syndication_editorial_members WHERE group_id = ? ORDER BY article_id
    LIMIT ${MAX_GROUP_MEMBERS + 1}))`;

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, 'invalid_syndication_editorial_request');
  return result.data;
}

function scope(members: Member[], keeperId: number | null) {
  const statuses = { pending: 0, approved: 0, hidden: 0, rejected: 0 };
  let differentReporting = 0;
  let pendingDifferentReporting = 0;
  for (const [ , , , status, different] of members) {
    statuses[status as keyof typeof statuses]++;
    if (different) {
      differentReporting++;
      if (status === 'pending') pendingDifferentReporting++;
    }
  }
  const pendingKeeper = members.some(member => member[0] === keeperId && member[3] === 'pending');
  const pendingCandidates = statuses.pending - pendingDifferentReporting - Number(pendingKeeper);
  const eligibleDomains = new Set(members.filter(member => !member[4]).map(member => member[5]));
  const withoutPeer = eligibleDomains.size < 2 ? pendingCandidates : 0;
  return { total: members.length, statuses, different_reporting: differentReporting,
    pending_different_reporting: pendingDifferentReporting, pending_without_peer: withoutPeer,
    target_count: pendingCandidates - withoutPeer };
}

function present(op: Operation) {
  const { snapshot_json, ...fields } = op;
  return { ...fields, scope: scope(JSON.parse(snapshot_json) as Member[], op.keeper_id),
    remaining: op.target_count - op.committed - op.conflicted };
}

async function operation(db: D1Database, groupId: number, id: string): Promise<Operation> {
  const op = await db.prepare(`SELECT action.*, rule.expires_at AS rule_expires_at
    FROM media_syndication_editorial_actions action
    LEFT JOIN media_syndication_rejection_rules rule ON rule.id = action.id
    WHERE action.id = ? AND action.group_id = ?`).bind(id, groupId).first<Operation>();
  if (!op) throw new HttpError(404, 'syndication_action_not_found');
  return op;
}

async function preview(db: D1Database, groupId: number, input: unknown): Promise<Response> {
  const { keeper_id: keeperId, future_rejection: future, rationale } = parse(Preview, input);
  if (keeperId !== null && future) throw new HttpError(400, 'future_rejection_requires_reject_all');
  const data = await db.prepare(`SELECT g.revision, g.normalised_title, ${SNAPSHOT_SQL} AS snapshot_json,
    ${syndicationDifferentReportingSql('g.id')} AS different_reporting,
    EXISTS (SELECT 1 FROM media_syndication_rejection_rules r WHERE r.group_id = g.id
      AND r.ended_at IS NULL AND r.expires_at > ${NOW_SQL}) AS active_rule
    FROM media_syndication_groups g WHERE g.id = ?`).bind(groupId, groupId)
    .first<{ revision: number; normalised_title: string; snapshot_json: string;
      different_reporting: number; active_rule: number }>();
  if (!data) throw new HttpError(404, 'syndication_group_not_found');
  const members = JSON.parse(data.snapshot_json) as Member[];
  if (members.length > MAX_GROUP_MEMBERS) throw new HttpError(409, 'syndication_action_group_too_large');
  const keeperSnapshot = members.find(member => member[0] === keeperId);
  if (keeperId !== null && (!keeperSnapshot || keeperSnapshot[4])) {
    throw new HttpError(409, 'syndication_keeper_ineligible');
  }
  const counts = scope(members, keeperId);
  if (future && data.different_reporting) {
    throw new HttpError(409, 'syndication_rule_reference_ambiguous');
  }
  if (future && data.active_rule) throw new HttpError(409, 'syndication_rule_already_active');
  if (future && new Set(members.map(member => member[5])).size < 2) {
    throw new HttpError(409, 'syndication_group_no_eligible_cross_publisher_peers');
  }
  const id = crypto.randomUUID();
  const now = Date.now();
  const previewExpires = new Date(now + 15 * 60_000).toISOString();
  await db.prepare(`INSERT INTO media_syndication_editorial_actions
    (id, group_id, group_revision, keeper_id, snapshot_json, target_count, future_rejection,
      rationale, actor_type, created_at, preview_expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'authenticated_admin', ?, ?)`)
    .bind(id, groupId, data.revision, keeperId, data.snapshot_json, counts.target_count,
      Number(future), rationale, new Date(now).toISOString(), previewExpires).run();
  const keeper = keeperSnapshot ? await db.prepare(`SELECT id, title, publisher, canonical_url, status
    FROM media_articles WHERE id = ? AND revision = ? AND status = ?`)
    .bind(keeperSnapshot[0], keeperSnapshot[2], keeperSnapshot[3]).first() : null;
  if (keeperId !== null && !keeper) throw new HttpError(409, 'syndication_keeper_changed');
  return json({ action: present(await operation(db, groupId, id)), title: data.normalised_title, keeper,
    projected_rule_expiry: future ? new Date(now + SEVEN_DAYS_MS).toISOString() : null });
}

async function confirm(db: D1Database, op: Operation): Promise<void> {
  if (op.confirmed_at) return;
  if (!op.target_count && !op.future_rejection) throw new HttpError(409, 'syndication_no_pending_targets');
  const now = new Date();
  const timestamp = now.toISOString();
  const expiry = new Date(now.getTime() + SEVEN_DAYS_MS).toISOString();
  await db.batch([
    db.prepare(`UPDATE media_syndication_editorial_actions AS action
      SET confirmed_at = ?, completed_at = CASE WHEN target_count = 0 THEN ? END
      WHERE id = ? AND confirmed_at IS NULL AND preview_expires_at > ${NOW_SQL}
        AND group_revision = (SELECT revision FROM media_syndication_groups WHERE id = action.group_id)
        AND snapshot_json = ${SNAPSHOT_SQL}
        AND NOT EXISTS (SELECT 1 FROM media_syndication_editorial_actions other
          WHERE other.group_id = action.group_id AND other.confirmed_at IS NOT NULL
            AND other.completed_at IS NULL)
        AND (future_rejection = 0 OR (
          NOT ${syndicationDifferentReportingSql('action.group_id')} AND NOT EXISTS (
            SELECT 1 FROM media_syndication_rejection_rules r WHERE r.group_id = action.group_id
              AND r.ended_at IS NULL AND r.expires_at > ${NOW_SQL})))`)
      .bind(timestamp, timestamp, op.id, op.group_id),
    db.prepare(`INSERT INTO media_syndication_rejection_rules
      (id, group_id, title_key, normalisation, reference_json, earliest_published_day,
        latest_published_day, action_id, actor_type, rationale, activated_at, expires_at)
      SELECT action.id, g.id, g.title_key, ?,
        (SELECT json_group_array(json_array(value->>0, value->>1, value->>5))
          FROM json_each(action.snapshot_json)),
        (SELECT min(value->>6) FROM json_each(action.snapshot_json)),
        (SELECT max(value->>6) FROM json_each(action.snapshot_json)),
        action.id, action.actor_type, action.rationale, action.confirmed_at, ?
      FROM media_syndication_editorial_actions action JOIN media_syndication_groups g ON g.id = action.group_id
      WHERE action.id = ? AND action.confirmed_at = ? AND action.future_rejection = 1
      ON CONFLICT(id) DO NOTHING`)
      .bind(SYNDICATION_NORMALISATION, expiry, op.id, timestamp),
  ]);
  if (!(await operation(db, op.group_id, op.id)).confirmed_at) {
    throw new HttpError(409, 'syndication_preview_stale_or_action_in_progress');
  }
}

// The snapshot contains whole-group membership; each batch can act only on
// its frozen target IDs. The cursor compare-and-set makes retries safe even
// when the HTTP response was lost or another dashboard is resuming the action.
const BATCH_SQL = `WITH targets AS MATERIALIZED (
  SELECT value->>0 AS id, value->>1 AS metadata_revision, value->>2 AS article_revision
  FROM media_syndication_editorial_actions action, json_each(action.snapshot_json)
  WHERE action.id = ? AND action.after_id = ? AND action.confirmed_at IS NOT NULL
    AND action.completed_at IS NULL
    AND value->>0 > action.after_id AND value->>3 = 'pending' AND value->>4 = 0
    AND value->>0 IS NOT action.keeper_id
  ORDER BY id LIMIT ${ACTION_BATCH}
)`;

async function advance(db: D1Database, op: Operation, after: number): Promise<void> {
  if (!op.confirmed_at) throw new HttpError(409, 'syndication_confirmation_required');
  if (op.completed_at || op.after_id > after) return;
  if (op.after_id !== after) throw new HttpError(409, 'syndication_progress_changed');
  const now = new Date().toISOString();
  const prefix = `syndication-editorial:${op.id}:`;
  await db.batch([
    db.prepare(`${BATCH_SQL}
      UPDATE media_articles AS a
      SET ${articleRejectionSql('? || a.id')}
      WHERE a.id IN (SELECT id FROM targets) AND a.status = 'pending'
        AND EXISTS (SELECT 1 FROM targets t JOIN media_syndication_editorial_members m
          ON m.article_id = t.id AND m.group_id = ? AND m.metadata_revision = t.metadata_revision
          JOIN media_syndication_editorial_actions action ON action.id = ?
          JOIN media_syndication_groups g ON g.id = m.group_id AND g.revision = action.group_revision
          WHERE t.id = a.id AND a.revision = t.article_revision AND m.different_reporting = 0
          AND EXISTS (
            SELECT 1 FROM json_each(action.snapshot_json) ref
            JOIN media_syndication_editorial_members peer ON peer.article_id = ref.value->>0
              AND peer.group_id = m.group_id AND peer.metadata_revision = ref.value->>1
            WHERE ref.value->>4 = 0 AND peer.different_reporting = 0
              AND peer.publisher_domain <> m.publisher_domain)
          AND (action.keeper_id IS NULL OR EXISTS (
            SELECT 1 FROM json_each(action.snapshot_json) keeper
            JOIN media_syndication_editorial_members k ON k.article_id = action.keeper_id
              AND k.group_id = m.group_id AND k.different_reporting = 0
            WHERE keeper.value->>0 = k.article_id AND k.status = keeper.value->>3
              AND keeper.value->>1 = k.metadata_revision AND keeper.value->>2 = k.article_revision)))`)
      .bind(op.id, after, prefix, now, now, op.group_id, op.id),
    db.prepare(`${BATCH_SQL}, outcome AS MATERIALIZED (
      SELECT max(t.id) AS last_id, count(*) AS processed, count(e.id) AS rejected
      FROM targets t LEFT JOIN media_article_events e ON e.event_key = ? || t.id
    )
    UPDATE media_syndication_editorial_actions
    SET after_id = coalesce(outcome.last_id, after_id), committed = committed + outcome.rejected,
      conflicted = conflicted + outcome.processed - outcome.rejected,
      completed_at = CASE WHEN committed + conflicted + outcome.processed = target_count THEN ? END
    FROM outcome WHERE id = ? AND after_id = ? AND completed_at IS NULL AND confirmed_at IS NOT NULL`)
      .bind(op.id, after, prefix, now, op.id, after),
  ]);
}

const RULE_COLUMNS = `r.id, r.group_id, g.normalised_title AS title, r.normalisation,
  r.action_id, r.previous_rule_id, r.actor_type, r.rationale, r.activated_at, r.expires_at,
  r.ended_at, r.ended_by, r.end_reason, json_array_length(r.reference_json) AS reference_count,
  (SELECT count(*) FROM media_article_events e
    WHERE e.event_key >= 'syndication-rule:' || r.id || ':'
      AND e.event_key < 'syndication-rule:' || r.id || ';') AS applied_count,
  CASE WHEN r.ended_at IS NOT NULL THEN r.end_reason
    WHEN r.expires_at <= ${NOW_SQL} THEN 'expired' ELSE 'active' END AS state,
  CASE WHEN r.ended_at IS NULL AND r.expires_at > ${NOW_SQL} THEN CASE
    WHEN ${syndicationDifferentReportingSql('r.group_id')} THEN 'different_reporting'
    WHEN ${syndicationStaleReferencesSql('r')} THEN 'stale_references' END END AS blocked_reason`;

async function ruleChange(db: D1Database, request: Request, groupId: number, input: unknown): Promise<Response> {
  const change = parse(RuleChange, input);
  if (change.action === 'cancel') {
    const saved = await db.prepare(`UPDATE media_syndication_rejection_rules
      SET ended_at = ${NOW_SQL}, ended_by = 'authenticated_admin', end_reason = 'cancelled'
      WHERE group_id = ? AND id = ? AND ended_at IS NULL AND expires_at > ${NOW_SQL}`)
      .bind(groupId, change.rule_id).run();
    if (!saved.meta.changes && !await db.prepare(`SELECT id FROM media_syndication_rejection_rules
      WHERE group_id = ? AND id = ? AND end_reason = 'cancelled'`).bind(groupId, change.rule_id).first()) {
      throw new HttpError(409, 'syndication_rule_no_longer_active');
    }
  } else {
    const key = parse(Id, request.headers.get('Idempotency-Key'));
    const now = new Date();
    const stamp = now.toISOString();
    await db.batch([
      db.prepare(`INSERT INTO media_syndication_rejection_rules
        (id, group_id, title_key, normalisation, reference_json, earliest_published_day,
          latest_published_day, action_id, previous_rule_id, actor_type, rationale, activated_at, expires_at)
        SELECT ?, prior.group_id, prior.title_key, prior.normalisation, prior.reference_json,
          prior.earliest_published_day, prior.latest_published_day, prior.action_id, prior.id,
          'authenticated_admin', ?, ?, ?
        FROM media_syndication_rejection_rules prior
        WHERE prior.id = ? AND prior.group_id = ? AND prior.normalisation = ?
          AND prior.ended_at IS ?
          AND (CASE WHEN prior.ended_at IS NOT NULL THEN prior.end_reason
            WHEN prior.expires_at <= ${NOW_SQL} THEN 'expired' ELSE 'active' END) = ?
          AND prior.id = (SELECT newer.id FROM media_syndication_rejection_rules newer
            WHERE newer.group_id = prior.group_id ORDER BY newer.activated_at DESC, newer.rowid DESC LIMIT 1)
          AND NOT ${syndicationDifferentReportingSql('prior.group_id')}
          AND NOT ${syndicationStaleReferencesSql('prior')}
        ON CONFLICT DO NOTHING`)
        .bind(key, change.rationale, stamp, new Date(now.getTime() + SEVEN_DAYS_MS).toISOString(),
          change.rule_id, groupId, SYNDICATION_NORMALISATION, change.expected_ended_at, change.expected_state),
      db.prepare(`UPDATE media_syndication_rejection_rules
        SET ended_at = ?, ended_by = 'authenticated_admin', end_reason = 'renewed'
        WHERE id = ? AND ended_at IS NULL AND expires_at > ? AND EXISTS (
          SELECT 1 FROM media_syndication_rejection_rules next WHERE next.id = ?
            AND next.previous_rule_id = ? AND next.group_id = ? AND next.rationale = ?
            AND next.activated_at = ?)`)
        .bind(stamp, change.rule_id, stamp, key, change.rule_id, groupId, change.rationale, stamp),
    ]);
    if (!await db.prepare(`SELECT id FROM media_syndication_rejection_rules WHERE id = ?
      AND previous_rule_id = ? AND group_id = ? AND rationale = ?`)
      .bind(key, change.rule_id, groupId, change.rationale).first()) {
      throw new HttpError(409, 'syndication_rule_changed_or_references_stale');
    }
  }
  return editorialState(db, groupId);
}

async function editorialState(db: D1Database, groupId?: number, search = new URLSearchParams()): Promise<Response> {
  const cursors = ['actions_before', 'rules_before'].map(key => {
    const raw = search.get(key);
    if (raw === null) return null;
    if (!/^[1-9]\d{0,14}$/.test(raw)) throw new HttpError(400, 'invalid_syndication_cursor');
    return Number(raw);
  });
  if ([...search.keys()].some(key => !['actions_before', 'rules_before'].includes(key) ||
      search.getAll(key).length !== 1)) throw new HttpError(400, 'invalid_syndication_parameters');

  const size = 20;
  const groupFilter = groupId ? 'AND g.id = ?' : '';
  const groupBindings = groupId ? [groupId] : [];
  const [actionBefore, ruleBefore] = cursors;
  const [actions, rules] = await db.batch<{ list_id: number }>([
    db.prepare(`SELECT action.rowid AS list_id, action.id, action.group_id, g.normalised_title AS title,
      action.confirmed_at, action.completed_at, action.target_count, action.committed, action.conflicted,
      action.target_count - action.committed - action.conflicted AS remaining
      FROM media_syndication_editorial_actions action JOIN media_syndication_groups g ON g.id = action.group_id
      WHERE action.confirmed_at IS NOT NULL ${groupFilter} ${actionBefore ? 'AND action.rowid < ?' : ''}
      ORDER BY action.rowid DESC LIMIT ?`).bind(...groupBindings, ...(actionBefore ? [actionBefore] : []), size + 1),
    db.prepare(`SELECT r.rowid AS list_id, ${RULE_COLUMNS},
        r.id = (SELECT newest.id FROM media_syndication_rejection_rules newest
          WHERE newest.group_id = r.group_id ORDER BY newest.activated_at DESC, newest.rowid DESC LIMIT 1) AS latest
      FROM media_syndication_rejection_rules r JOIN media_syndication_groups g ON g.id = r.group_id
      WHERE 1 = 1 ${groupFilter} ${ruleBefore ? 'AND r.rowid < ?' : ''}
      ORDER BY r.rowid DESC LIMIT ?`).bind(...groupBindings, ...(ruleBefore ? [ruleBefore] : []), size + 1),
  ]);
  const actionRows = actions?.results ?? [];
  const ruleRows = rules?.results ?? [];
  return json({ actions: actionRows.slice(0, size), rules: ruleRows.slice(0, size),
    actions_next: actionRows.length > size ? actionRows[size - 1]?.list_id : null,
    rules_next: ruleRows.length > size ? ruleRows[size - 1]?.list_id : null });
}

export async function handleSyndicationEditorial(request: Request, url: URL, db: D1Database,
  readBody: (request: Request) => Promise<unknown>): Promise<Response | null> {
  if (url.pathname === '/admin/syndication/editorial') {
    if (request.method !== 'GET') throw new HttpError(405, 'method_not_allowed');
    return editorialState(db, undefined, url.searchParams);
  }
  const match = /^\/admin\/syndication\/([1-9]\d{0,14})\/editorial(?:\/(preview|rules|[a-f0-9-]{36})(?:\/(confirm|advance))?)?$/.exec(url.pathname);
  if (!match) return null;
  const groupId = Number(match[1]);
  const [, , resource, command] = match;
  const isRead = !resource || (resource !== 'preview' && resource !== 'rules' && !command);
  if (request.method !== (isRead ? 'GET' : 'POST')) throw new HttpError(405, 'method_not_allowed');
  if (!resource) return editorialState(db, groupId, url.searchParams);
  if (url.search) throw new HttpError(400, 'invalid_syndication_parameters');
  if (resource === 'preview' && !command) return preview(db, groupId, await readBody(request));
  if (resource === 'rules' && !command) return ruleChange(db, request, groupId, await readBody(request));
  const op = await operation(db, groupId, parse(Id, resource));
  if (command === 'confirm') {
    parse(Confirm, await readBody(request));
    await confirm(db, op);
  }
  if (command === 'advance') await advance(db, op, parse(Advance, await readBody(request)).after_id);
  return json({ action: present(command ? await operation(db, groupId, op.id) : op) });
}
