import { publicSyndicationVisibilitySql } from './syndication';

export const HOMEPAGE_LATEST_SIX_SCOPE = 'homepage_latest_6';

export type HomepageLatestSixState = {
  generation: number;
  snapshot_json: string;
  updated_at: string;
};

export type HomepageLatestSixSnapshotRow = {
  id: number;
  canonical_url: string;
  title: string;
  display_title: string | null;
  publisher: string;
  published_at: string | null;
  preview_image_url: string | null;
};

export function homepageLatestSixSnapshot(rows: readonly HomepageLatestSixSnapshotRow[]): string {
  return JSON.stringify(rows.map(row => ({
    id: row.id,
    canonical_url: row.canonical_url,
    title: row.title,
    display_title: row.display_title,
    publisher: row.publisher,
    published_at: row.published_at,
    preview_image_url: row.preview_image_url,
  })));
}

export function reconciledHomepageLatestSixState(previous: HomepageLatestSixState,
  rows: readonly HomepageLatestSixSnapshotRow[], updatedAt: string): HomepageLatestSixState {
  const snapshot_json = homepageLatestSixSnapshot(rows);
  return snapshot_json === previous.snapshot_json ? previous : {
    generation: previous.generation + 1,
    snapshot_json,
    updated_at: updatedAt,
  };
}

function publicImageAdmissionOpenSql(article: string): string {
  return `NOT EXISTS (SELECT 1 FROM media_publisher_admission_deferrals admission
    WHERE admission.released_at IS NULL AND (
      admission.canonical_url_hash = ${article}.canonical_url_hash
      OR admission.canonical_url_hash = (SELECT current_article.canonical_url_hash
        FROM media_article_identity_aliases alias
        JOIN media_articles current_article ON current_article.id = alias.article_id
        WHERE alias.canonical_url_hash = ${article}.canonical_url_hash)
      OR admission.canonical_url_hash IN (SELECT alias.canonical_url_hash
        FROM media_article_identity_aliases alias
        WHERE alias.article_id = ${article}.id)))`;
}

const HOMEPAGE_SNAPSHOT_CTE = `
  WITH latest_six AS (
    SELECT a.id, a.canonical_url, a.title, a.display_title, a.publisher, a.published_at, a.feed_sort_at,
      CASE WHEN s.retired_at IS NOT NULL OR NOT ${publicImageAdmissionOpenSql('a')} THEN NULL
        WHEN selected.selection_type IS NOT NULL THEN CASE
          WHEN selected.selection_type = 'publisher_upload'
            AND a.image_policy = 'local_copy_permitted'
            AND s.image_policy = 'local_copy_permitted'
            AND s.retired_at IS NULL
          THEN 'local:' || selected.content_sha256
          WHEN selected.selection_type = 'independent_upload'
            AND a.image_policy IS NOT 'blocked' AND s.image_policy IS NOT 'blocked'
            AND s.retired_at IS NULL
            AND json_type(selected.rights_json, '$.permitted_uses.public_website') = 'true'
            AND json_type(selected.rights_json, '$.credit_required') = 'false'
          THEN 'local:' || selected.content_sha256
          ELSE NULL END
        WHEN EXISTS (SELECT 1 FROM media_legacy_image_domain_blocked_articles blocked WHERE blocked.article_id=a.id) THEN NULL
        WHEN a.image_policy = 'remote_preview' AND s.image_policy = 'remote_preview'
        THEN CASE WHEN a.og_image_url IS NOT NULL THEN a.og_image_url
          WHEN a.source_key='communities-against-woodsmoke' THEN 'placeholder:/source-images/communities-against-woodsmoke-default.png'
          ELSE NULL END
        WHEN a.image_policy = 'local_copy_permitted'
          AND s.image_policy = 'local_copy_permitted'
          AND li.source_image_url = a.og_image_url
        THEN 'local:' || li.content_sha256 ELSE NULL END AS preview_image_url
    FROM media_articles a JOIN media_sources s ON s.source_key = a.source_key
    LEFT JOIN media_article_local_images li ON li.article_id = a.id
    LEFT JOIN media_article_current_image_selections selected ON selected.article_id = a.id
    WHERE a.status = 'approved' AND ${publicSyndicationVisibilitySql('a')}
    ORDER BY a.feed_sort_at DESC, a.id DESC LIMIT 6
  ), snapshot AS (
    SELECT coalesce(json_group_array(json_object(
      'id', id,
      'canonical_url', canonical_url,
      'title', title,
      'display_title', display_title,
      'publisher', publisher,
      'published_at', published_at,
      'preview_image_url', preview_image_url
    )), '[]') AS snapshot_json
    FROM (SELECT * FROM latest_six ORDER BY feed_sort_at DESC, id DESC)
  )`;

const RECONCILE_HOMEPAGE_LATEST_SIX_SQL = `${HOMEPAGE_SNAPSHOT_CTE}
  INSERT INTO media_public_feed_state (scope, generation, snapshot_json, updated_at, syndication_dirty)
  SELECT '${HOMEPAGE_LATEST_SIX_SCOPE}', 1, snapshot_json, ?, 0 FROM snapshot WHERE true
  ON CONFLICT(scope) DO UPDATE SET
    generation = media_public_feed_state.generation +
      CASE WHEN media_public_feed_state.snapshot_json IS NOT excluded.snapshot_json THEN 1 ELSE 0 END,
    snapshot_json = excluded.snapshot_json,
    updated_at = CASE WHEN media_public_feed_state.snapshot_json IS NOT excluded.snapshot_json
      THEN excluded.updated_at ELSE media_public_feed_state.updated_at END,
    syndication_dirty = 0
  WHERE media_public_feed_state.snapshot_json IS NOT excluded.snapshot_json
    OR media_public_feed_state.syndication_dirty = 1`;

export async function homepageLatestSixState(db: D1Database): Promise<HomepageLatestSixState> {
  const statement = db.prepare(`SELECT generation, snapshot_json, updated_at, syndication_dirty
    FROM media_public_feed_state WHERE scope = ?`).bind(HOMEPAGE_LATEST_SIX_SCOPE);
  let state = await statement.first<HomepageLatestSixState & { syndication_dirty?: number }>();
  if (state?.syndication_dirty === 1) {
    // A metadata correction may invalidate syndication evidence outside ordinary
    // admin/discovery reconciliation. Repair once before advertising a version;
    // unchanged latest-six output must retain its generation and timestamp.
    await reconcileHomepageLatestSixStatement(db).run();
    state = await statement.first<HomepageLatestSixState & { syndication_dirty?: number }>();
    if (state?.syndication_dirty === 1) throw new Error('homepage_latest_six_concurrent_metadata_change');
  }
  if (!state || !Number.isSafeInteger(state.generation) || state.generation < 1) {
    throw new Error('homepage_latest_six_state_unavailable');
  }
  return { generation: state.generation, snapshot_json: state.snapshot_json, updated_at: state.updated_at };
}

// SQLite obtains the write lock before this conditional UPSERT evaluates its snapshot CTE.
// The statement therefore cannot commit an older snapshot over a newer reconciliation.
export async function reconcileHomepageLatestSix(db: D1Database): Promise<HomepageLatestSixState> {
  await reconcileHomepageLatestSixStatement(db).run();
  return homepageLatestSixState(db);
}

export function reconcileHomepageLatestSixStatement(db: D1Database): D1PreparedStatement {
  return db.prepare(RECONCILE_HOMEPAGE_LATEST_SIX_SQL).bind(new Date().toISOString());
}
