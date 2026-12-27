import { allTopicsPredicate, selectedTopicSlugs, boundedLimit, readRemotePreviewImage, publicSyndicationVisibilitySql, homepageLatestSixSnapshot, homepageLatestSixState, HttpError, httpFailure, json, meaningfulSearchTerms, MAX_SEARCH_QUERY_CHARACTERS, reconcileHomepageLatestSix, storedRemotePreviewUrl, isOperatorSelectedImage, currentLocalImageVersion, permittedStoredImageUrl, publicPreviewImageUrl,
  blockedPublisherHosts, requirePublisherDomainAllowed, sha256, sourcePresentationPlaceholderPath, type PublicArticle } from '@uk-aq-media/core';
import { imageCacheVersion, versionedArticleImageUrl } from './image-cache-version';
import { handleResearchPublic } from './research';

type PreviewSelection = {
  id: number;
  source_key: string;
  og_image_url: string | null;
  article_image_policy: string;
  source_image_policy: string;
  local_image_source_url?: string | null;
  local_image_content_sha256?: string | null;
  selected_image_type?: 'publisher_upload' | 'independent_upload' | 'protected_clear' | 'identity_invalidated' | 'domain_blocked' | null;
  selected_image_object_key?: string | null;
  selected_image_content_sha256?: string | null;
  selected_image_content_type?: string | null;
  selected_image_byte_size?: number | null;
  selected_image_rights_json?: string | null;
  source_retired_at?: string | null;
  admission_open?: number;
  legacy_image_domain_blocked?: number;
};
type FeedRow = PublicArticle & PreviewSelection & { feed_sort_at: string; topics_json: string;
  topic_slugs_json?: string;
  pollutants_json: string; locations_json: string };
type ImageRow = {
  canonical_url: string;
  revision: number; updated_at: string; source_updated_at: string;
  image_platform_provenance: string | null;
  source_key: string;
  og_image_url: string | null;
  canonical_domain: string;
  article_image_policy: string;
  source_image_policy: string;
  local_image_object_key: string | null;
  local_image_source_url: string | null;
  local_image_content_sha256: string | null;
  local_image_content_type: string | null;
  local_image_byte_size: number | null;
  selected_image_type: 'publisher_upload' | 'independent_upload' | 'protected_clear' | 'identity_invalidated' | 'domain_blocked' | null;
  selected_image_object_key: string | null;
  selected_image_content_sha256: string | null;
  selected_image_content_type: string | null;
  selected_image_byte_size: number | null;
  selected_image_rights_json: string | null;
  source_retired_at: string | null;
  admission_open: number;
  legacy_image_domain_blocked: number;
};
const SEARCH_FIELDS = ['title', 'publication', 'author', 'content'] as const;
type SearchField = typeof SEARCH_FIELDS[number];

const IMAGE_CACHE_TTL_SECONDS = 24 * 60 * 60;
const CACHED_IMAGE_ORIGINS = 'X-Media-Image-Origins';
const HOMEPAGE_CACHE_TTL_SECONDS = 24 * 60 * 60;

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

type HomepageRow = {
  id: number;
  canonical_url: string;
  title: string;
  display_title: string | null;
  publisher: string;
  published_at: string | null;
} & PreviewSelection;

// Retain the public module interface used by existing structural checks.
export { publicPreviewImageUrl } from '@uk-aq-media/core';

export function decodeArticleCursor(raw: string | null): [string, number] | null {
  if (!raw) return null;
  try {
    if (raw.length > 200) throw new Error();
    const value: unknown = JSON.parse(atob(raw));
    if (!Array.isArray(value) || value.length !== 2 ||
        typeof value[0] !== 'string' ||
        !(/^\d{4}-\d{2}-\d{2}$/.test(value[0]) ||
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value[0])) ||
        typeof value[1] !== 'number' || !Number.isSafeInteger(value[1]) || value[1] < 1) throw new Error();
    return [value[0], value[1]];
  } catch { throw new HttpError(400, 'invalid_before_cursor'); }
}

function searchRequest(url: URL): { terms: string[]; fields: SearchField[] } {
  for (const key of url.searchParams.keys()) {
    if (!['q', 'fields', 'limit', 'before', 'topic'].includes(key)) throw new HttpError(400, 'invalid_search_query');
  }
  if (url.searchParams.getAll('q').length !== 1) throw new HttpError(400, 'invalid_search_query');
  const query = url.searchParams.get('q')?.trim() ?? '';
  if (!query || [...query].length > MAX_SEARCH_QUERY_CHARACTERS) {
    throw new HttpError(400, 'invalid_search_query');
  }
  const rawFields = url.searchParams.get('fields');
  if (url.searchParams.getAll('fields').length > 1) throw new HttpError(400, 'invalid_search_fields');
  const fields = rawFields === null ? [...SEARCH_FIELDS] : rawFields.split(',') as SearchField[];
  if (!fields.length || fields.some(field => !SEARCH_FIELDS.includes(field)) ||
      new Set(fields).size !== fields.length || fields.some(field => field.trim() !== field)) {
    throw new HttpError(400, 'invalid_search_fields');
  }
  return { terms: meaningfulSearchTerms(query), fields };
}

async function publicArticles(origin: string, rows: FeedRow[]): Promise<unknown[]> {
  return Promise.all(rows.map(async ({ feed_sort_at: _sort, topics_json, topic_slugs_json,
    pollutants_json, locations_json, featured, article_image_policy,
    source_image_policy, local_image_source_url, local_image_content_sha256,
    selected_image_type, selected_image_content_sha256, selected_image_rights_json,
    selected_image_object_key: _selectionObjectKey, selected_image_content_type: _selectionContentType,
    selected_image_byte_size: _selectionByteSize,
    source_retired_at,
    admission_open, legacy_image_domain_blocked,
    ...article }) => ({ ...article,
    og_image_url: selected_image_type || legacy_image_domain_blocked ? null : article.og_image_url,
    preview_image_url: await publicPreviewImageUrl(origin, {
      ...article, article_image_policy, source_image_policy,
      local_image_source_url, local_image_content_sha256,
      selected_image_type, selected_image_content_sha256, selected_image_rights_json,
      source_retired_at, admission_open, legacy_image_domain_blocked,
    }),
    featured: featured === 1,
    topics: JSON.parse(topics_json), topic_slugs: JSON.parse(topic_slugs_json ?? '[]'),
    pollutants: JSON.parse(pollutants_json),
    locations: JSON.parse(locations_json) })));
}

async function articleSearch(url: URL, env: MediaPublicEnv): Promise<Response> {
  const { terms, fields } = searchRequest(url);
  const selectedTopics = selectedTopicSlugs(url);
  const limit = boundedLimit(url);
  const before = decodeArticleCursor(url.searchParams.get('before'));
  if (terms.length === 0) return json({ articles: [], next_before: null }, 200, 'no-store');
  const selected = new Set(fields);
  const clauses = [
    selected.has('title') ? "instr(lower(a.title), term.value) > 0 OR instr(lower(coalesce(a.display_title, '')), term.value) > 0" : '',
    selected.has('publication') ? 'instr(lower(a.publisher), term.value) > 0' : '',
    selected.has('author') ? "instr(lower(coalesce(a.author, '')), term.value) > 0" : '',
    selected.has('content') ? `s.search_index_policy = 'feed_body_text' AND EXISTS (
      SELECT 1 FROM media_article_search_terms st WHERE st.article_id = a.id
        AND st.source_key = a.source_key AND st.term = term.value)` : '',
  ].filter(Boolean).join(' OR ');
  const statement = env.MEDIA_DB.prepare(`SELECT a.id, a.source_key, a.canonical_url,
    a.title, a.display_title, a.display_title_origin, a.publisher, a.author,
    a.published_at, a.discovered_at, a.feed_sort_at,
    a.summary, a.why_it_matters, a.editorial_content_origin, a.featured,
    a.topics_json, a.pollutants_json, a.locations_json, a.og_image_url,
    (SELECT coalesce(json_group_array(t.slug), '[]')
      FROM media_article_topics at JOIN topics t ON t.id = at.topic_id AND t.is_active = 1
      WHERE at.article_id = a.id) AS topic_slugs_json,
    a.image_policy AS article_image_policy, s.image_policy AS source_image_policy,
    li.source_image_url AS local_image_source_url,
    li.content_sha256 AS local_image_content_sha256,
    selected.selection_type AS selected_image_type,
    selected.object_key AS selected_image_object_key,
    selected.content_sha256 AS selected_image_content_sha256,
    selected.content_type AS selected_image_content_type,
    selected.byte_size AS selected_image_byte_size,
    selected.rights_json AS selected_image_rights_json,
    s.retired_at AS source_retired_at,
    EXISTS (SELECT 1 FROM media_legacy_image_domain_blocked_articles blocked WHERE blocked.article_id=a.id) AS legacy_image_domain_blocked,
      ${publicImageAdmissionOpenSql('a')} AS admission_open
    FROM media_articles a JOIN media_sources s ON s.source_key = a.source_key
    LEFT JOIN media_article_local_images li ON li.article_id = a.id
    LEFT JOIN media_article_current_image_selections selected ON selected.article_id = a.id
    WHERE a.status = 'approved' AND ${publicSyndicationVisibilitySql('a')}
      AND NOT EXISTS (SELECT 1 FROM json_each(?) term WHERE NOT (${clauses}))
      ${selectedTopics.length ? `AND ${allTopicsPredicate('a', 'media_article_topics')}` : ''}
      ${before ? 'AND (a.feed_sort_at, a.id) < (?, ?)' : ''}
    ORDER BY a.feed_sort_at DESC, a.id DESC LIMIT ?`);
  const bindings = [JSON.stringify(terms),
    ...(selectedTopics.length ? [JSON.stringify(selectedTopics)] : []), ...(before ?? []), limit + 1];
  const { results } = await statement.bind(...bindings).all<FeedRow>();
  const page = results.slice(0, limit);
  const last = page.at(-1);
  return json({ articles: await publicArticles(url.origin, page),
    next_before: results.length > limit && last
      ? btoa(JSON.stringify([last.feed_sort_at, last.id])) : null }, 200, 'no-store');
}

function homepageGeneration(url: URL): number {
  if (url.searchParams.size !== 1) throw new HttpError(400, 'invalid_homepage_generation');
  const raw = url.searchParams.get('generation');
  if (!raw || !/^\d{1,15}$/.test(raw)) throw new HttpError(400, 'invalid_homepage_generation');
  const generation = Number(raw);
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new HttpError(400, 'invalid_homepage_generation');
  }
  return generation;
}

function staleHomepageGeneration(generation: number): Response {
  return json({ error: 'stale_homepage_generation', generation }, 409, 'no-store');
}

async function homepageRows(db: D1Database): Promise<HomepageRow[]> {
  const { results } = await db.prepare(`SELECT a.id, a.canonical_url, a.title, a.display_title,
      a.publisher, a.published_at, a.source_key, a.og_image_url,
      a.image_policy AS article_image_policy, s.image_policy AS source_image_policy,
      li.source_image_url AS local_image_source_url,
      li.content_sha256 AS local_image_content_sha256,
      selected.selection_type AS selected_image_type,
      selected.content_sha256 AS selected_image_content_sha256,
      selected.rights_json AS selected_image_rights_json,
      s.retired_at AS source_retired_at,
      EXISTS (SELECT 1 FROM media_legacy_image_domain_blocked_articles blocked WHERE blocked.article_id=a.id) AS legacy_image_domain_blocked,
      ${publicImageAdmissionOpenSql('a')} AS admission_open
    FROM media_articles a JOIN media_sources s ON s.source_key = a.source_key
    LEFT JOIN media_article_local_images li ON li.article_id = a.id
    LEFT JOIN media_article_current_image_selections selected ON selected.article_id = a.id
    WHERE a.status = 'approved' AND ${publicSyndicationVisibilitySql('a')}
    ORDER BY a.feed_sort_at DESC, a.id DESC LIMIT 6`).all<HomepageRow>();
  return results;
}

async function homepageFeedResponse(origin: string, rows: HomepageRow[]): Promise<Response> {
  const articles = await Promise.all(rows.map(async article => ({
    id: article.id,
    canonical_url: article.canonical_url,
    title: article.title,
    display_title: article.display_title,
    publisher: article.publisher,
    published_at: article.published_at,
    preview_image_url: await publicPreviewImageUrl(origin, article),
  })));
  return json({ articles }, 200,
    `public, max-age=${HOMEPAGE_CACHE_TTL_SECONDS}, s-maxage=${HOMEPAGE_CACHE_TTL_SECONDS}, immutable`);
}

function homepageSnapshot(rows: HomepageRow[]): string {
  return homepageLatestSixSnapshot(rows.map(article => ({
    id: article.id,
    canonical_url: article.canonical_url,
    title: article.title,
    display_title: article.display_title,
    publisher: article.publisher,
    published_at: article.published_at,
    // Track eligible fallback as well: a protected clear must change a cached
    // homepage whose preceding selection was the source placeholder.
    preview_image_url: permittedStoredImageUrl(article) ??
      (currentLocalImageVersion(article)
        ? `local:${article.selected_image_content_sha256 ?? article.local_image_content_sha256}` : null) ??
      (sourcePresentationPlaceholderPath(article) ? `placeholder:${sourcePresentationPlaceholderPath(article)}` : null),
  })));
}

async function homepageVersion(env: MediaPublicEnv): Promise<Response> {
  const state = await homepageLatestSixState(env.MEDIA_DB);
  return json({ generation: state.generation }, 200, 'no-store');
}

async function homepageFeed(request: Request, env: MediaPublicEnv,
  context: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const requestedGeneration = homepageGeneration(url);
  const cacheKey = new Request(new URL(`/articles/homepage?generation=${requestedGeneration}`, url.origin),
    { method: 'GET' });
  try {
    const cached = await caches.default.match(cacheKey);
    if (cached) return cached;
  } catch {
    console.warn(JSON.stringify({ event: 'homepage_latest_six_cache_read_failed' }));
  }

  const initialState = await homepageLatestSixState(env.MEDIA_DB);
  if (initialState.generation !== requestedGeneration) {
    return staleHomepageGeneration(initialState.generation);
  }
  const rows = await homepageRows(env.MEDIA_DB);
  // Do not cache a feed built across a concurrent reconciliation boundary.
  const confirmedState = await homepageLatestSixState(env.MEDIA_DB);
  if (confirmedState.generation !== requestedGeneration) {
    return staleHomepageGeneration(confirmedState.generation);
  }
  if (confirmedState.snapshot_json !== homepageSnapshot(rows)) {
    // A writer may have committed its article mutation just before its follow-up reconciliation.
    // Repair that short state gap rather than caching changed rows under the old generation.
    const reconciledState = await reconcileHomepageLatestSix(env.MEDIA_DB);
    return staleHomepageGeneration(reconciledState.generation);
  }
  const response = await homepageFeedResponse(url.origin, rows);
  context.waitUntil((async () => {
    try { await caches.default.put(cacheKey, response.clone()); }
    catch { console.warn(JSON.stringify({ event: 'homepage_latest_six_cache_write_failed' })); }
  })());
  return response;
}

function imageResponse(bytes: Uint8Array, contentType: string): Response {
  return new Response(bytes, { status: 200, headers: {
    'Cache-Control': 'no-store',
    'Content-Type': contentType,
    'Content-Length': String(bytes.byteLength),
    'Content-Security-Policy': "default-src 'none'",
    'X-Content-Type-Options': 'nosniff',
  } });
}

async function articleImage(request: Request, env: MediaPublicEnv,
  context: ExecutionContext, id: number): Promise<Response> {
  const row = await env.MEDIA_DB.prepare(`SELECT a.source_key, a.canonical_url, a.og_image_url, a.image_platform_provenance,
    a.revision, a.updated_at, s.updated_at AS source_updated_at,
    a.image_policy AS article_image_policy, s.image_policy AS source_image_policy,
    s.canonical_domain, li.object_key AS local_image_object_key,
    li.source_image_url AS local_image_source_url,
    li.content_sha256 AS local_image_content_sha256,
    li.content_type AS local_image_content_type, li.byte_size AS local_image_byte_size,
    selected.selection_type AS selected_image_type,
    selected.object_key AS selected_image_object_key,
    selected.content_sha256 AS selected_image_content_sha256,
    selected.content_type AS selected_image_content_type,
    selected.byte_size AS selected_image_byte_size,
    selected.rights_json AS selected_image_rights_json,
    s.retired_at AS source_retired_at,
    EXISTS (SELECT 1 FROM media_legacy_image_domain_blocked_articles blocked WHERE blocked.article_id=a.id) AS legacy_image_domain_blocked,
      ${publicImageAdmissionOpenSql('a')} AS admission_open
    FROM media_articles a
    JOIN media_sources s ON s.source_key = a.source_key
    LEFT JOIN media_article_local_images li ON li.article_id = a.id
    LEFT JOIN media_article_current_image_selections selected ON selected.article_id = a.id
    WHERE a.id = ? AND a.status = 'approved'`).bind(id).first<ImageRow>();
  if (!row || row.source_retired_at || !row.admission_open) throw new HttpError(404, 'image_not_found');
  const requestUrl = new URL(request.url);
  if (row.selected_image_type) {
    const selectedVersion = currentLocalImageVersion(row);
    if (!selectedVersion || !row.selected_image_object_key || !row.selected_image_content_type ||
        row.source_retired_at || !row.admission_open ||
        row.selected_image_type === 'protected_clear') throw new HttpError(404, 'image_not_found');
    const canonicalImageUrl = new URL(`/article-images/${id}`, requestUrl.origin);
    canonicalImageUrl.searchParams.set('v', selectedVersion);
    if (requestUrl.searchParams.get('v') !== selectedVersion) {
      return new Response(null, { status: 302, headers: {
        'Cache-Control': 'no-store', Location: canonicalImageUrl.href,
      } });
    }
    const object = await env.MEDIA_IMAGES.get(row.selected_image_object_key);
    if (!object) throw new HttpError(404, 'image_not_found');
    return new Response(object.body, { status: 200, headers: {
      'Cache-Control': 'no-store', 'Content-Type': row.selected_image_content_type,
      'Content-Length': String(row.selected_image_byte_size ?? object.size),
      'X-Content-Type-Options': 'nosniff',
    } });
  }
  if (row.legacy_image_domain_blocked) throw new HttpError(404, 'image_not_found');
  const localVersion = currentLocalImageVersion(row);
  if (localVersion) {
    if (!row.local_image_object_key || !row.local_image_content_type) {
      throw new HttpError(404, 'image_not_found');
    }
    const canonicalImageUrl = new URL(`/article-images/${id}`, requestUrl.origin);
    canonicalImageUrl.searchParams.set('v', localVersion);
    const suppliedVersion = requestUrl.searchParams.get('v');
    if (suppliedVersion !== localVersion) {
      return new Response(null, { status: 302, headers: {
        'Cache-Control': 'no-store', Location: canonicalImageUrl.href,
      } });
    }
    const object = await env.MEDIA_IMAGES.get(row.local_image_object_key);
    if (!object) throw new HttpError(404, 'image_not_found');
    return new Response(object.body, { status: 200, headers: {
      'Cache-Control': 'no-store',
      'Content-Type': row.local_image_content_type,
      'Content-Length': String(row.local_image_byte_size ?? object.size),
      'X-Content-Type-Options': 'nosniff',
    } });
  }
  if (row.article_image_policy !== 'remote_preview' ||
      row.source_image_policy !== 'remote_preview') throw new HttpError(404, 'image_not_found');
  const publisherUrl = storedRemotePreviewUrl(row);
  if (!publisherUrl || !row.og_image_url) throw new HttpError(404, 'image_not_found');
  await requirePublisherDomainAllowed(env.MEDIA_DB, publisherUrl);

  const expectedVersion = await imageCacheVersion(row.og_image_url);
  const suppliedVersion = requestUrl.searchParams.get('v');
  const canonicalImageUrl = await versionedArticleImageUrl(requestUrl.origin, id,
    row.og_image_url);
  if (suppliedVersion !== null && suppliedVersion !== expectedVersion) {
    return new Response(null, { status: 302, headers: {
      'Cache-Control': 'no-store',
      Location: canonicalImageUrl,
    } });
  }
  const internalCacheUrl = new URL(canonicalImageUrl);
  internalCacheUrl.searchParams.set('authority', await sha256(JSON.stringify(['selection-v2', row.revision,
    row.updated_at, row.source_updated_at, row.source_key, row.canonical_url, row.image_platform_provenance])));
  const cacheKey = new Request(internalCacheUrl, { method: 'GET' });
  let cached: Response | undefined;
  try { cached = await caches.default.match(cacheKey); }
  catch {
    console.warn(JSON.stringify({ event: 'article_image_cache_read_failed', article_id: id }));
  }
  const cachedHosts = cached?.headers.get(CACHED_IMAGE_ORIGINS)?.split(',');
  if (cached && cachedHosts?.[0] === new URL(publisherUrl).hostname) {
    const redirectHosts = cachedHosts.slice(1);
    if (redirectHosts.length && (await blockedPublisherHosts(env.MEDIA_DB, redirectHosts)).size) {
      throw new HttpError(404, 'image_not_found');
    }
    const headers = new Headers(cached.headers);
    headers.delete(CACHED_IMAGE_ORIGINS);
    headers.set('Cache-Control', 'no-store');
    return new Response(cached.body, { status: cached.status, headers });
  }

  const { bytes, contentType, hosts } = await readRemotePreviewImage(publisherUrl, row,
    url => requirePublisherDomainAllowed(env.MEDIA_DB, url),
    isOperatorSelectedImage(row));
  const response = imageResponse(bytes, contentType);
  const headers = new Headers(response.headers);
  headers.set(CACHED_IMAGE_ORIGINS, hosts.join(','));
  headers.set('Cache-Control', `public, max-age=${IMAGE_CACHE_TTL_SECONDS}`);
  const cacheResponse = new Response(response.clone().body, { status: response.status, headers });
  context.waitUntil((async () => {
    try { await caches.default.put(cacheKey, cacheResponse); }
    catch {
      console.warn(JSON.stringify({ event: 'article_image_cache_write_failed', article_id: id }));
    }
  })());
  return response;
}

export default {
  async fetch(request, env, context): Promise<Response> {
    try {
      const url = new URL(request.url);
      const researchResponse = await handleResearchPublic(request, url, env.MEDIA_DB);
      if (researchResponse) return researchResponse;
      const imageMatch = /^\/article-images\/([1-9]\d*)$/.exec(url.pathname);
      if (imageMatch) {
        if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
        const id = Number(imageMatch[1]);
        if (!Number.isSafeInteger(id)) throw new HttpError(400, 'invalid_article_id');
        return await articleImage(request, env, context, id);
      }
      if (url.pathname === '/articles/homepage/version') {
        if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
        if (url.searchParams.size !== 0) throw new HttpError(400, 'invalid_homepage_version_query');
        return await homepageVersion(env);
      }
      if (url.pathname === '/articles/homepage') {
        if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
        return await homepageFeed(request, env, context);
      }
      if (url.pathname === '/articles/search') {
        if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
        return await articleSearch(url, env);
      }
      if (url.pathname !== '/articles') return json({ error: 'not_found' }, 404);
      if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
      const limit = boundedLimit(url);
      const before = decodeArticleCursor(url.searchParams.get('before'));
      const selectedTopics = selectedTopicSlugs(url);
      const statement = env.MEDIA_DB.prepare(`SELECT a.id, a.source_key, a.canonical_url,
        a.title, a.display_title, a.display_title_origin, a.publisher, a.author,
        a.published_at, a.discovered_at, a.feed_sort_at,
        a.summary, a.why_it_matters, a.editorial_content_origin, a.featured,
        a.topics_json, a.pollutants_json, a.locations_json, a.og_image_url,
    (SELECT coalesce(json_group_array(t.slug), '[]')
      FROM media_article_topics at JOIN topics t ON t.id = at.topic_id AND t.is_active = 1
      WHERE at.article_id = a.id) AS topic_slugs_json,
        a.image_policy AS article_image_policy, s.image_policy AS source_image_policy,
        li.source_image_url AS local_image_source_url,
        li.content_sha256 AS local_image_content_sha256,
        selected.selection_type AS selected_image_type,
        selected.content_sha256 AS selected_image_content_sha256,
        selected.rights_json AS selected_image_rights_json,
        s.retired_at AS source_retired_at,
        EXISTS (SELECT 1 FROM media_legacy_image_domain_blocked_articles blocked WHERE blocked.article_id=a.id) AS legacy_image_domain_blocked,
      ${publicImageAdmissionOpenSql('a')} AS admission_open
        FROM media_articles a JOIN media_sources s ON s.source_key = a.source_key
        LEFT JOIN media_article_local_images li ON li.article_id = a.id
        LEFT JOIN media_article_current_image_selections selected ON selected.article_id = a.id
        WHERE a.status = 'approved' AND ${publicSyndicationVisibilitySql('a')}
        ${selectedTopics.length ? `AND ${allTopicsPredicate('a', 'media_article_topics')}` : ''}
        ${before ? 'AND (a.feed_sort_at, a.id) < (?, ?)' : ''}
        ORDER BY a.feed_sort_at DESC, a.id DESC LIMIT ?`);
      const { results } = await statement.bind(
        ...(selectedTopics.length ? [JSON.stringify(selectedTopics)] : []),
        ...(before ?? []), limit + 1).all<FeedRow>();
      const page = results.slice(0, limit);
      const last = page.at(-1);
      const articles = await publicArticles(url.origin, page);
      return json({ articles, next_before: results.length > limit && last ?
        btoa(JSON.stringify([last.feed_sort_at, last.id])) : null }, 200,
      'public, max-age=300, s-maxage=300, must-revalidate');
    } catch (error) { return httpFailure(error); }
  },
} satisfies ExportedHandler<MediaPublicEnv>;
