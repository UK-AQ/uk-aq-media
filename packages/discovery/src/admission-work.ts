import {
  canonicalizeUrl, domainBoundarySql, indexSyndicationHashes, loadAuthorRules, loadSource, permitsImageMetadata,
  publisherAdmissionSql,
  isPublicSubstackArticleUrl, isSubstackInboxUrl, isSubstackPublisherDomain, publisherHttpsUrl, reconcileHomepageLatestSix,
  requirePublisherDomainAllowed, SourceSchema,
  type AuthorRule, type DiscoveredArticle, type Source,
} from '@uk-aq-media/core';
import { ADMISSION_TABLE as table, loadArticleAcquisition, type AdmissionRow } from './admission-state';
import { protectedHeadline, publisherAdmissionEvidence } from './admission-evidence';
import { metadataEditProtectedSql, metadataWorkSourceEligible, resumeReleasedArticleMetadataWork,
  seedArticleMetadataWork } from './article-metadata-work';
import { revalidatePublisherRequest } from './article-metadata-fetch';
import { configuredGuardianRouteKeys, discoverGuardian } from './guardian';
import { publisherDiscoveryRouteConfigured, publisherDiscoveryRules, mediaDeterministicRelevanceFilter } from './index';
import { persistArticle, persistDiscoveryEvidence, persistPossibleDuplicateHold } from './persistence';
import { resolvePublisherMetadata, publisherRssMetadata, permitsPublisherHtml,
  type PublisherMetadata } from './publisher-metadata';
import { ScanError } from './rss';

const HOUR = 3_600_000;
const LEASE_MS = 5 * 60_000;
const RETRY_HOURS = [2, 8, 24, 48, 72];
const HORIZON_MS = 7 * 24 * HOUR;
const DISPATCH_LIMIT = 4;
const iso = (time: number) => new Date(time).toISOString();

export async function schedulePublisherAdmission(db: D1Database, queue: Queue<unknown>): Promise<void> {
  const now = Date.now();
  const { results } = await db.prepare(`UPDATE ${table} SET dispatch_until = ?
    WHERE canonical_url_hash IN (SELECT canonical_url_hash FROM ${table}
      WHERE next_at <= ? AND (lease_until IS NULL OR lease_until <= ?)
        AND (dispatch_until IS NULL OR dispatch_until <= ?)
      ORDER BY next_at, canonical_url_hash LIMIT ${DISPATCH_LIMIT})
    RETURNING canonical_url_hash`).bind(iso(now + LEASE_MS), iso(now), iso(now), iso(now))
    .all<{ canonical_url_hash: string }>();
  if (!results.length) return;
  await queue.sendBatch(results.map(row => ({
    body: { type: 'publisher_admission_recheck', hash: row.canonical_url_hash },
  })));
  console.info(JSON.stringify({ event: 'publisher_admission_dispatched', count: results.length }));
}

type HeldArticle = {
  id: number; revision: number; status: string; source_key: string; title: string;
  author: string | null; published_at: string | null; og_image_url: string | null;
  display_title: string | null; display_title_origin: string | null;
  protected_title: number; protected_author: number; protected_date: number; protected_image: number; image_policy: string;
  identity_manual: number;
};

async function reconcileRelease(db: D1Database, hash: string, token: string): Promise<void> {
  if (!await indexSyndicationHashes(db, [hash])) throw new Error('admission_syndication_failed');
  await reconcileHomepageLatestSix(db);
  await db.prepare(`UPDATE ${table} SET reconcile_pending = 0, next_at = NULL,
    lease_token = NULL, lease_until = NULL WHERE canonical_url_hash = ? AND lease_token = ?`)
    .bind(hash, token).run();
}

function temporaryManualSource(row: AdmissionRow): Source | null {
  if (row.provider_key !== 'manual' || !row.source_key.startsWith('manual-')) return null;
  return SourceSchema.parse({ source_key: row.source_key, canonical_domain: new URL(row.canonical_url).hostname,
    name: row.publisher, source_type: 'publisher', enabled: false, publication_policy: 'manual',
    review_level: 'enhanced', priority: 50, discovery_method: 'deferred',
    discovery_config: { retain_excerpt: false }, content_fetch_policy: 'article_head_allowed',
    ai_content_policy: 'disabled', image_policy: 'remote_preview', search_index_policy: 'metadata_only' });
}

async function checkPublisher(db: D1Database, row: AdmissionRow, source: Source, articleId: number | null,
  articleImagePolicy: string, listing: DiscoveredArticle | undefined, targets: string[]): Promise<PublisherMetadata> {
  const now = new Date().toISOString();
  const listingMatch = listing && publisherRssMetadata(row.canonical_url, source.name, [listing], now);
  const listingMetadata = listingMatch && { ...listingMatch, first_party_listing: true };
  const allow = async (url: string) => {
    await requirePublisherDomainAllowed(db, url);
    targets.push(url);
  };
  if (source.source_key === 'the-guardian') {
    if (listingMetadata) return listingMetadata;
    const route = row.provider_key === 'publisher_rss'
      ? configuredGuardianRouteKeys(source).find(key => key === row.route_key) : undefined;
    if (!route || articleImagePolicy !== 'remote_preview') throw new Error('admission_listing_route_unavailable');
    const feed = await discoverGuardian(source, route, async (input, init) => {
      await allow(String(input));
      return fetch(input, revalidatePublisherRequest(init ?? {}));
    });
    const match = publisherRssMetadata(row.canonical_url, source.name, feed.articles, now);
    if (match) return { ...match, first_party_listing: true };
    throw new Error('admission_listing_no_longer_contains_article');
  }
  const permitted = permitsImageMetadata(source.image_policy, articleImagePolicy);
  if (listingMetadata && (listingMetadata.publisher_restriction ||
      (!permitted || !permitsPublisherHtml(source)) && row.restriction < 3)) return listingMetadata;
  if (!permitted) throw new Error('article_head_not_permitted');
  const current = await resolvePublisherMetadata(db, articleId, row, source, {
    title: listing?.title ?? row.headline, author: null, published_at: null, image_url: null,
    fresh: true, verifyAccess: row.restriction > 0, revalidate: true, admissionRecheck: true,
  }, url => targets.push(url));
  if (!listingMetadata || !current.public_article) return current;
  return { ...current, published_at: current.published_at ?? listingMetadata.published_at,
    author: current.author ?? listingMetadata.author, image_url: current.image_url ?? listingMetadata.image_url };
}

type RecheckResult = { status: 'checked' | 'skipped'; result: string };

function observedDeferral(evidence: ReturnType<typeof publisherAdmissionEvidence>): string {
  return evidence.restriction === 3 ? 'password_required' :
    evidence.restriction === 2 ? 'protected_headline' :
    evidence.restriction === 1 ? 'provider_headline' : 'future_publication';
}

export async function recheckPublisherAdmission(db: D1Database, hash: string,
  options: { operator?: boolean; listing?: DiscoveredArticle;
    provenance?: Pick<AdmissionRow, 'source_key' | 'provider_key' | 'route_key'> } = {}): Promise<RecheckResult> {
  const started = Date.now();
  const now = iso(started);
  const token = crypto.randomUUID();
  const observation = options.listing &&
    !isSubstackInboxUrl(options.listing.canonical_url, 'substack.com') &&
    !isSubstackInboxUrl(options.listing.original_url, 'substack.com') ? options.listing : undefined;
  const signature = observation ? JSON.stringify([observation.title, observation.published_at,
    observation.publisher_restriction ?? 0]) : null;
  let row = await db.prepare(`UPDATE ${table}
    SET lease_token = ?, lease_until = ?, dispatch_until = NULL,
      listing_signature = coalesce(?, listing_signature)
    WHERE canonical_url_hash = ? AND (lease_until IS NULL OR lease_until <= ?)
      AND outcome <> 'approved_anomaly'
      AND ((? IS NULL AND next_at <= ?) OR (? = 1 AND released_at IS NULL
        AND (last_checked_at IS NULL OR last_checked_at <= ?))
        OR (? IS NOT NULL AND released_at IS NULL AND listing_signature IS NOT ?))
    RETURNING *`).bind(token, iso(started + LEASE_MS), signature, hash, now, signature, now,
      Number(Boolean(options.operator)), iso(started - LEASE_MS), signature, signature)
    .first<AdmissionRow>();
  if (!row) {
    const current = options.operator ? await db.prepare(`SELECT released_at, lease_until, outcome FROM ${table}
      WHERE canonical_url_hash = ?`).bind(hash).first<Pick<AdmissionRow, 'released_at' | 'lease_until' | 'outcome'>>() : null;
    const result = current?.released_at ? 'already_released' :
      current?.outcome === 'approved_anomaly' ? 'not_available' :
      current?.lease_until && current.lease_until > now ? 'in_progress' : current ? 'cooldown' : 'not_due';
    return { status: 'skipped', result };
  }
  async function reconcileCommittedRelease(): Promise<void> {
    try { await reconcileRelease(db, hash, token); }
    catch (error) {
      // The release and edits have committed. Leave downstream work due for the queue.
      if (!options.operator) throw error;
      console.warn(JSON.stringify({ event: 'publisher_admission_reconciliation_pending' }));
    }
  }
  if (row.reconcile_pending) {
    await reconcileCommittedRelease();
    return { status: 'skipped', result: 'already_released' };
  }

  const atBoundary = !row.future_at || row.future_at <= now;
  async function defer(outcome: string, result = outcome, evidence?: ReturnType<typeof publisherAdmissionEvidence>):
    Promise<RecheckResult> {
    const future = evidence?.date ? evidence.futureAt : row!.future_at;
    const anchor = evidence?.futureAt && evidence.futureAt !== row!.future_at
      ? evidence.futureAt : row!.retry_anchor_at ?? now;
    const reset = Boolean(evidence?.futureAt && evidence.futureAt !== row!.future_at);
    const attempts = reset ? 0 : atBoundary && !options.operator && !observation ? row!.attempts + 1 : row!.attempts;
    const retry = RETRY_HOURS[attempts - 1];
    const nextRetry = retry === undefined ? null : iso(started + retry * HOUR);
    const withinHorizon = nextRetry !== null && Date.parse(nextRetry) <= Date.parse(anchor) + HORIZON_MS;
    const next = future && future > now ? future :
      options.operator || observation ? row!.next_at : withinHorizon ? nextRetry : null;
    const state = next === null && outcome !== 'approved_anomaly' ? 'exhausted' : outcome;
    const saved = await db.prepare(`UPDATE ${table} SET published_at = coalesce(?, published_at), future_at = ?,
      restriction = max(restriction, ?), attempts = ?, retry_anchor_at = ?, next_at = ?,
      last_checked_at = ?, last_seen_at = CASE WHEN ? = 1 THEN max(last_seen_at, ?) ELSE last_seen_at END,
      outcome = ?, last_result = ?, lease_token = NULL, lease_until = NULL
      WHERE canonical_url_hash = ? AND lease_token = ?`)
      .bind(evidence?.date ?? null, future, evidence?.restriction ?? 0, attempts, anchor,
        outcome === 'approved_anomaly' ? null : next, now, Number(Boolean(evidence)), now, state, result, hash, token).run();
    if (!saved.meta.changes) return { status: 'skipped', result: 'concurrent_change' };
    console.info(JSON.stringify({ event: 'publisher_admission_recheck', outcome: state, result }));
    return { status: 'checked', result };
  }

  const allowed = async (targets: string[]) => db.prepare(`SELECT ${publisherAdmissionSql(targets)} AS allowed`)
    .first<number>('allowed');
  try {
    if (!options.operator && !observation && row.retry_anchor_at &&
        started > Date.parse(row.retry_anchor_at) + HORIZON_MS) {
      await db.prepare(`UPDATE ${table} SET outcome = 'exhausted', next_at = NULL,
        lease_token = NULL, lease_until = NULL WHERE canonical_url_hash = ? AND lease_token = ?`)
        .bind(hash, token).run();
      return { status: 'skipped', result: 'retry_horizon_elapsed' };
    }
    const existing = await db.prepare(`SELECT a.id, a.revision, a.status, a.source_key, a.title, a.author,
      a.published_at, a.og_image_url, a.image_policy, a.display_title, a.display_title_origin,
      a.identity_manual,
      ${metadataEditProtectedSql('a.id', 'original-title')} AS protected_title,
      ${metadataEditProtectedSql('a.id', 'author')} AS protected_author,
      ${metadataEditProtectedSql('a.id', 'published-at')} AS protected_date,
      ${metadataEditProtectedSql('a.id', 'image')} AS protected_image
      FROM media_articles a WHERE a.canonical_url_hash = ? OR EXISTS (
        SELECT 1 FROM media_article_identity_aliases alias
        WHERE alias.canonical_url_hash = ? AND alias.article_id = a.id) LIMIT 1`)
      .bind(hash, hash).first<HeldArticle>();
    if (existing) {
      row = { ...row, source_key: existing.source_key,
        headline: existing.title, held_article_id: existing.id };
      const owner = await db.prepare(`SELECT canonical_url, original_url, source_key, publisher
        FROM media_articles WHERE id = ?`).bind(existing.id)
        .first<{ canonical_url: string; original_url: string; source_key: string; publisher: string }>();
      if (owner) row = { ...row, canonical_url: owner.canonical_url, original_url: owner.original_url,
        source_key: owner.source_key, publisher: owner.publisher ?? row.publisher };
    }
    if (existing?.status === 'approved') return await defer('approved_anomaly');
    const observedDiscovery = options.provenance && (!existing || existing.source_key === options.provenance.source_key)
      ? options.provenance : row;
    const acquisition = existing ? await loadArticleAcquisition(db, existing.id) : null;
    const discovery = existing && acquisition &&
        (acquisition.provider_key === 'manual' || observedDiscovery.provider_key === 'admin_metadata')
      ? { source_key: existing.source_key, ...acquisition } : observedDiscovery;
    const sourceKey = existing?.source_key ?? discovery.source_key;
    const configured = await loadSource(db, sourceKey);
    let source = configured;
    if (!source && !existing && sourceKey === row.source_key) {
      const temporary = temporaryManualSource(row);
      if (temporary && !await db.prepare('SELECT 1 FROM media_sources WHERE source_key = ?')
        .bind(sourceKey).first()) source = temporary;
    }
    if (!source) return await defer('source_ineligible');
    const listingUrl = observation?.canonical_url ?? observation?.original_url;
    const listingIsSafe = Boolean(observation && listingUrl &&
      publisherHttpsUrl(listingUrl, source) && canonicalizeUrl(listingUrl, source) === row.canonical_url &&
      (!isSubstackPublisherDomain(source) || isPublicSubstackArticleUrl(listingUrl, source)));
    const listing = listingIsSafe ? observation : undefined;
    const targets = [row.canonical_url, row.original_url, ...(listing?.publisher_resolved_urls ?? [])];
    const manual = existing ? acquisition?.provider_key === 'manual' : discovery.provider_key === 'manual';
    const gdelt = discovery.provider_key === 'gdelt';
    const gdeltScope = `coalesce((SELECT scope.publisher_scope FROM media_publisher_domain_scope scope
      WHERE ${domainBoundarySql('c.publisher_host', 'scope.publisher_domain')}
      ORDER BY length(scope.publisher_domain) DESC LIMIT 1),
      CASE WHEN c.publisher_domain LIKE '%.uk' THEN 'uk' ELSE 'unknown' END) = 'uk'`;
    const gdeltEligible = `EXISTS (SELECT 1 FROM media_gdelt_candidates c
      WHERE c.canonical_url_hash = ? AND ${gdeltScope})`;
    if (!source.enabled && !(source.source_key.startsWith('discovered-publisher-') ||
        manual) ||
        !publisherHttpsUrl(row.original_url, source) ||
        canonicalizeUrl(row.original_url, source) !== row.canonical_url || !await allowed(targets)) {
      return await defer('source_ineligible');
    }
    const authorRules = source.source_key === 'the-guardian'
      ? await loadAuthorRules(db, source.source_key) : [];
    if (discovery.provider_key.startsWith('publisher_') &&
        !publisherDiscoveryRouteConfigured(source, discovery.route_key, authorRules) ||
        gdelt && !await db.prepare(`SELECT ${gdeltEligible} AS eligible`).bind(hash).first<number>('eligible')) {
      return await defer('source_ineligible');
    }
    if (!atBoundary && !options.operator && !listing?.published_at) {
      return await defer('future_publication');
    }
    const listingEvidence = listing && publisherAdmissionEvidence(listing, true, now);
    if (listingEvidence?.deferred) return await defer('still_deferred', observedDeferral(listingEvidence), listingEvidence);
    // A listing correction can move the boundary without an early article fetch.
    const beforeBoundaryListing = !atBoundary && !options.operator && listing
      ? publisherRssMetadata(row.canonical_url, source.name, [listing], now) : null;
    let metadata: PublisherMetadata;
    try {
      metadata = beforeBoundaryListing ? { ...beforeBoundaryListing, first_party_listing: true }
        : await checkPublisher(db, { ...row, ...discovery }, source, existing?.id ?? null,
          existing?.image_policy ?? source.image_policy, listing, targets);
    } catch (error) {
      const code = error instanceof ScanError ? error.code : error instanceof Error ? error.message : '';
      const result = code === 'article_head_not_permitted' || code === 'admission_listing_route_unavailable' ||
          code.startsWith('publisher_domain_blocked:') ? 'source_ineligible' :
        code.startsWith('article_head_redirect_') || code === 'admission_listing_no_longer_contains_article' ||
          code === 'metadata_rss_article_not_found' ? 'identity_unverified' : 'retrieval_failed';
      return await defer('failed', result);
    }
    if (metadata.identity_diagnostic && metadata.identity_diagnostic !== 'metadata_identity_slash_verified') {
      return await defer('verification_unavailable', 'identity_unverified');
    }
    const verifiedHeadline = metadata.verified_headline ??
      (metadata.first_party_listing ? metadata.title : null);
    const evidence = publisherAdmissionEvidence({ title: verifiedHeadline,
      published_at: metadata.published_at, publisher_restriction: metadata.publisher_restriction }, true, now);
    if (evidence.deferred) return await defer('still_deferred', observedDeferral(evidence), evidence);
    if (metadata.published_at_conflict || !atBoundary && !evidence.date) {
      return await defer('verification_unavailable',
        metadata.published_at_conflict ? 'publication_date_conflict' : 'publication_date_unverified');
    }
    if (row.restriction && !metadata.public_article && (row.restriction === 3 || !metadata.first_party_listing)) {
      return await defer('verification_unavailable',
        metadata.partial_failure ? 'retrieval_failed' :
          metadata.access_identity_verified === false ? 'identity_unverified' : 'public_content_unverified');
    }
    if (!verifiedHeadline || metadata.partial_failure && !metadata.public_article) {
      return await defer('verification_unavailable', metadata.partial_failure ? 'retrieval_failed' : 'headline_unverified');
    }
    const article: DiscoveredArticle = { canonical_url: row.canonical_url, original_url: row.original_url,
      canonical_url_hash: hash, publisher: source.name, title: verifiedHeadline, author: metadata.author,
      published_at: evidence.date ?? row.published_at, categories: listing?.categories ??
        JSON.parse(row.categories_json) as string[], title_context: null, preview_url: metadata.image_url,
      image_platform_provenance: metadata.image_platform_provenance,
      display_title: null, display_title_origin: null, preview_metadata_checked_at: metadata.checked_at,
      publisher_resolved_urls: targets };
    const rules: AuthorRule[] | null = manual ? [] : gdelt
      ? mediaDeterministicRelevanceFilter.evaluate({ ...article, categories: [] }).relevant ? [] : null
      : publisherDiscoveryRules(source, discovery.route_key, article, authorRules);
    if (!rules) return await defer('source_ineligible');

    const storedDate = existing?.published_at;
    const repairTitle = existing?.status === 'pending' && !existing.protected_title && protectedHeadline(existing.title);
    const repairDisplayTitle = existing?.display_title_origin === 'publisher' && protectedHeadline(existing.display_title);
    const edits = existing?.status === 'pending' ? {
      title: repairTitle ? article.title : existing.title,
      display_title: repairDisplayTitle ? null : existing.display_title,
      published_at: storedDate ?? (existing.protected_date ? null : evidence.date),
      author: existing.author ?? (existing.protected_author ? null : article.author),
      image: existing.og_image_url ?? (!existing.protected_image && permitsImageMetadata(source.image_policy, existing.image_policy)
        ? article.preview_url : null),
    } : null;
    const previewAllowed = permitsImageMetadata(source.image_policy, existing?.image_policy);
    if (!previewAllowed) article.preview_url = null;
    const mutation = `publisher-admission:${token}`;
    const sourceGuard = configured ? `EXISTS (SELECT 1 FROM media_sources s WHERE s.source_key = ?
      AND s.retired_at IS NULL AND s.enabled = ? AND s.image_policy = ? AND s.publication_policy = ?
      AND s.canonical_domain = ? AND s.review_level = ? AND s.content_fetch_policy = ?)`
      : 'NOT EXISTS (SELECT 1 FROM media_sources WHERE source_key = ?)';
    const release = db.prepare(`UPDATE ${table} SET released_at = ?, outcome = 'released',
      last_checked_at = ?, last_seen_at = max(last_seen_at, ?), last_result = 'released',
      released_article_title = ?, released_article_date = ?,
      next_at = ?, reconcile_pending = 1,
      held_article_id = coalesce(held_article_id, ?)
      WHERE canonical_url_hash = ? AND lease_token = ? AND released_at IS NULL
        AND ${publisherAdmissionSql(targets)}
        AND ${sourceGuard}
        ${gdelt ? `AND ${gdeltEligible}` : ''}
        AND (? IS NULL AND NOT EXISTS (SELECT 1 FROM media_articles a WHERE a.canonical_url_hash = ?)
          OR EXISTS (SELECT 1 FROM media_articles a WHERE a.id = ? AND a.status = ?
            AND a.revision = ? AND a.source_key = ? AND a.image_policy = ? AND a.title IS ?
            AND a.author IS ? AND a.published_at IS ? AND a.og_image_url IS ?))
      RETURNING canonical_url_hash`).bind(now, now, now, edits?.title ?? existing?.title ?? null,
        edits?.published_at ?? storedDate ?? null, iso(started + LEASE_MS),
        existing?.id ?? null, hash, token, source.source_key,
        ...(configured ? [Number(source.enabled), source.image_policy, source.publication_policy,
          source.canonical_domain, source.review_level, source.content_fetch_policy] : []),
        ...(gdelt ? [hash] : []), existing?.id ?? null, hash, existing?.id ?? null, existing?.status ?? null, existing?.revision ?? null,
        existing?.source_key ?? null, existing?.image_policy ?? null, existing?.title ?? null,
        existing?.author ?? null, storedDate ?? null, existing?.og_image_url ?? null);
    const statements = [release];
    const released = `EXISTS (SELECT 1 FROM ${table} d WHERE d.canonical_url_hash = ?
      AND d.lease_token = ? AND d.released_at IS NOT NULL)`;
    if (existing && edits && (edits.title !== existing.title || edits.author !== existing.author ||
      edits.published_at !== existing.published_at || edits.image !== existing.og_image_url ||
      edits.display_title !== existing.display_title)) {
      statements.push(db.prepare(`UPDATE media_articles SET title = ?, author = ?, published_at = ?,
        display_title = ?, display_title_origin = CASE WHEN ? THEN NULL ELSE display_title_origin END,
        preview_metadata_checked_at = CASE WHEN og_image_url IS NULL AND ? IS NOT NULL THEN ?
          ELSE preview_metadata_checked_at END,
        image_platform_provenance = CASE WHEN og_image_url IS NULL AND ? IS NOT NULL THEN ?
          ELSE image_platform_provenance END,
        og_image_url = ?, revision = revision + 1, mutation_key = ?, updated_at = ?
        WHERE id = ? AND ${released}`).bind(edits.title, edits.author, edits.published_at,
          edits.display_title, Number(repairDisplayTitle), edits.image,
          now, edits.image, article.image_platform_provenance ?? null, edits.image, mutation, now, existing.id, hash, token),
      db.prepare(`INSERT INTO media_article_events
        (event_key, article_id, event_type, actor_type, from_status, to_status, revision, created_at, metadata_json)
        SELECT ?, id, 'edited', 'discovery', status, status, revision, ?, ?
        FROM media_articles WHERE id = ? AND mutation_key = ?`)
        .bind(mutation, now, JSON.stringify({ field: 'publisher_admission_release',
          verified_publication_date: evidence.date,
          before: { title: existing.title, author: existing.author, published_at: existing.published_at,
            display_title: existing.display_title, image: existing.og_image_url }, after: edits }), existing.id, mutation));
    }
    if (existing && edits && metadataWorkSourceEligible(source, existing.image_policy) &&
        (!edits.image && !existing.protected_image || !edits.author && !existing.protected_author || !edits.published_at && !existing.protected_date)) {
      statements.push(resumeReleasedArticleMetadataWork(db, existing.id, hash, token, now));
    }
    if (!existing && !manual) {
      const approvalKey = rules.some(rule => rule.publication_policy === 'auto_approve')
        ? `author-auto:${token}:${hash}` : mutation;
      statements.push(persistArticle(db, source, article, rules, approvalKey, now, true,
        gdelt ? 'gdelt' : 'publisher', token));
      const duplicate = persistPossibleDuplicateHold(db, source, article, rules, now, true);
      if (duplicate) statements.push(duplicate);
      for (const route of gdelt ? article.categories : [discovery.route_key]) {
        statements.push(persistDiscoveryEvidence(db, source, discovery.provider_key, route, article, rules, approvalKey, now));
      }
      statements.push(db.prepare(`UPDATE media_gdelt_candidates SET promoted_article_id =
        (SELECT id FROM media_articles WHERE canonical_url_hash = ?), updated_at = ?
        WHERE canonical_url_hash = ? AND promoted_article_id IS NULL AND ${released}`)
        .bind(hash, now, hash, hash, token));
      if (permitsImageMetadata(source.image_policy)) {
        statements.push(seedArticleMetadataWork(db, [{ hash, status: 'partial' }], now));
      }
    }
    const [committed] = await db.batch(statements);
    if (!committed?.results.length) return await defer('concurrent_change');
  } catch {
    return await defer('failed');
  }
  console.info(JSON.stringify({ event: 'publisher_admission_recheck', outcome: 'released' }));
  await reconcileCommittedRelease();
  return { status: 'checked', result: 'released' };
}
