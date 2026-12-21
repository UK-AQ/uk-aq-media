import {
  z, deleteArticleBodyTerms, feedBodySearchTerms, loadAuthorRules, loadSource, permitsAi,
  replaceArticleBodyTerms, blockedPublisherHosts, findPublisherDomainBlock,
  publisherHostname, publisherDomains, publisherAdmissionSql, requirePublisherDomainAllowed, HttpError, permitsImageMetadata,
  isPublicSubstackArticleUrl, isSubstackPublisherDomain,
  prospectiveSyndicationStatements, indexSyndicationHashes, reconcileHomepageLatestSix, type AuthorRule, type Source, type DiscoveredArticle,
} from '@uk-aq-media/core';
import {
  D1DisplayTitleNeuronLedger, DISPLAY_TITLE_AI_THRESHOLD, LocalRequestBudget,
  WorkersAiDisplayTitleProvider, displayTitleNeuronRates,
  suggestDisplayTitlePermitted,
} from '@uk-aq-media/enrichment';
import {
  normalisePublisherHeadline, permitsPublisherHtml, publisherMetadataFailure,
  resolvePublisherMetadata, verifiedPublisherHeadline, verifiedPublisherName,
} from './publisher-metadata';
import { observedMetadataOutcome, seedArticleMetadataWork } from './article-metadata-work';
import { discoverAqn } from './aqn';
import { CAWS_INDEX_ROUTE_KEY, configuredCawsIndex, discoverCaws } from './caws';
import {
  CLEAN_AIR_FUND_INDEX_ROUTE_KEY, CLEAN_AIR_FUND_RESOURCES_ROUTE_KEY,
  configuredCleanAirFundIndex, configuredCleanAirFundResources,
  discoverCleanAirFund, discoverCleanAirFundResources,
} from './clean-air-fund';
import { configuredDsawspIndex, discoverDsawsp } from './dsawsp';
import {
  configuredFamiliesForCleanAirIndex, discoverFamiliesForCleanAir,
  FAMILIES_FOR_CLEAN_AIR_SOURCE_KEY, FAMILIES_FOR_CLEAN_AIR_INDEX_ROUTE_KEY,
} from './families-for-clean-air';
import {
  configuredGlobalActionPlanIndex, discoverGlobalActionPlan, GLOBAL_ACTION_PLAN_INDEX_ROUTE_KEY,
  GLOBAL_ACTION_PLAN_SOURCE_KEY, hasGlobalActionPlanAirQualityTag,
} from './global-action-plan';
import { configuredNcasRouteKeys, discoverNcas, type NcasRouteKey } from './ncas';
import {
  configuredNewsIndexRoute, discoverNewsIndex, NEWS_INDEX_SOURCE_KEYS, newsIndexSourceMatches,
} from './news-index';
import {
  configuredPublisherRssRouteKeys, discoverPublisherRss, publisherRssArticleAllowed,
} from './publisher-rss';
import {
  configuredGuardianRouteKeys, discoverGuardian, guardianProfileRule, guardianRouteKind,
  guardianRouteRequiresRelevance,
  type GuardianRouteKey,
} from './guardian';
import { mediaDeterministicRelevanceFilter } from './relevance';
import { ScanError, type FeedFailureDiagnostics, type ScanRetry } from './rss';
import { isDeterministicPublisherRssFailure, isPublisherRssWork, publisherRssRetry } from './publisher-rss-retry';
import { persistPublisherRetryCooldown } from './publisher-retry-gate';
import {
  persistArticle, persistDiscoveryEvidence, persistPossibleDuplicateHold,
  publicationAuthorRule,
} from './persistence';

import { publisherAdmissionEvidence } from './admission-evidence';
import { ADMISSION_TABLE, admissionOpenSql, articleAdmissions, recordAdmission } from './admission-state';
import { recheckPublisherAdmission } from './admission-work';
export { publisherAdmissionEvidence } from './admission-evidence';
export { admissionApprovalSql, admissionDetails, admissionDiagnostics, admissionOpenSql, articleAdmission, articleAdmissions,
  loadAdmission, loadArticleAcquisition, recordAdmission } from './admission-state';
export { recheckPublisherAdmission, schedulePublisherAdmission } from './admission-work';
import { recordReviewExcerpts } from './review-evidence';
export { scheduleReviewEvidence, processReviewEvidence } from './review-evidence';
export {
  normalisePublisherHeadline, permitsPublisherHtml, publisherRssMetadata, resolvePublisherMetadata,
  hostnamePublisherLabel, verifiedPublisherName, type PublisherMetadata,
} from './publisher-metadata';
export {
  enrichPersistedArticle, metadataEditProtectedSql, metadataWorkSourceEligible,
  scheduleArticleMetadata, seedArticleMetadataWork,
} from './article-metadata-work';


export const DiscoveryMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('source_scan'),
    source_key: z.string().min(1).max(100),
    route_key: z.string().min(1).max(100).optional(),
    normal_poll_slot: z.number().int().nonnegative().optional(),
  }).strict(),
  z.object({ type: z.literal('publisher_admission_recheck'), hash: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  z.object({ type: z.literal('article_enrich'), article_id: z.number().int().positive() }).strict(),
  z.object({ type: z.literal('article_review_evidence'), article_id: z.number().int().positive(),
    token: z.uuid() }).strict(),
  z.object({ type: z.literal('syndication_index'),
    hashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1).max(10) }).strict(),
]);
export type DiscoveryMessage = z.infer<typeof DiscoveryMessageSchema>;
export { selectMetadataRepair } from './article-metadata-work';
export { ScanError } from './rss';
export { configuredNewsIndexRoute, NEWS_INDEX_SOURCE_KEYS, newsIndexSourceMatches } from './news-index';
export { recoverIqairNewsroomImage } from './iqair-newsroom-image';
export {
  acquirePublisherRetryGate, releasePublisherRetryGate, readPublisherRetryCooldowns,
  withPublisherRetryGate,
} from './publisher-retry-gate';
import { classifyImageDiagnostic } from './image-diagnostics';
export { boundedImageDiagnosticJson, classifyImageDiagnostic, safeDiagnosticHostname } from './image-diagnostics';
export { isDeterministicPublisherRssFailure, isPublisherRssWork, isTransientPublisherRssFailure,
  publisherRssCooldowns, publisherRssDeliveryGate } from './publisher-rss-retry';
export { OPENAQ_ROUTE_KEY, OPENAQ_SOURCE_KEY, OPENAQ_POLL_INTERVAL_MS,
  NORMAL_DISCOVERY_INTERVAL_MS, claimOpenAqPollSlot, openAqPollPhase, openAqPollSlot,
  openAqPollWindowIsOpen, nextOpenAqPollSlot, lastClaimedOpenAqPollSlot } from './openaq-polling';
export { parseAqnFeed, AQN_FEED } from './aqn';
export {
  configuredCawsIndex, discoverCaws, extractCawsIndexCandidates,
  CAWS_INDEX_ROUTE_KEY, CAWS_INDEX_URL, CAWS_MAX_ITEMS,
} from './caws';
export {
  configuredDsawspIndex, discoverDsawsp, extractDsawspArticleMetadata,
  extractDsawspIndexUrls, extractDsawspNextIndexUrl, DSAWSP_INDEX_ROUTE_KEY,
  DSAWSP_INDEX_URL, DSAWSP_MAX_INDEX_PAGES, DSAWSP_MAX_ITEMS,
} from './dsawsp';
export {
  configuredNcasRouteKeys, discoverNcas, extractNcasIndexCandidates, NCAS_TAG_ROUTES,
} from './ncas';
export {
  configuredGlobalActionPlanIndex, GLOBAL_ACTION_PLAN_INDEX_ROUTE_KEY, GLOBAL_ACTION_PLAN_SOURCE_KEY,
} from './global-action-plan';
export {
  configuredFamiliesForCleanAirIndex, FAMILIES_FOR_CLEAN_AIR_INDEX_ROUTE_KEY,
  FAMILIES_FOR_CLEAN_AIR_SOURCE_KEY,
} from './families-for-clean-air';
export {
  CLEAN_AIR_FUND_INDEX_ROUTE_KEY, CLEAN_AIR_FUND_INDEX_URL,
  CLEAN_AIR_FUND_RESOURCES_ROUTE_KEY, CLEAN_AIR_FUND_RESOURCES_URL,
  configuredCleanAirFundIndex, configuredCleanAirFundResources,
  discoverCleanAirFund, discoverCleanAirFundResources,
  extractCleanAirFundIndexCandidates, extractCleanAirFundResourcesCandidates,
} from './clean-air-fund';
export type { NcasRouteKey } from './ncas';
export {
  configuredPublisherRssRouteKeys, discoverPublisherRss, parsePublisherRssFeed,
  publisherRssArticleAllowed, PUBLISHER_RSS_ROUTES, validatePublisherRssConfiguration,
} from './publisher-rss';
export type { PublisherRssConfigurationDiagnostic, PublisherRssSourceKey } from './publisher-rss';
export {
  discoverArticleHeadPreviewMetadata, extractArticleHeadMetadata, fetchArticleHeadMetadata, normaliseMetadataText,
  publisherPublicationDate,
} from './article-head-metadata';
export { extractCawsArticlePreviewImage, fetchCawsArticlePreviewImage } from './caws-preview-image';
export type { ArticleHeadMetadata } from './article-head-metadata';
export {
  configuredGuardianRouteKeys, discoverGuardianCurrentRssImageView,
  discoverGuardianPreviewForArticle, GUARDIAN_RSS_HOST, GUARDIAN_ROUTES, GUARDIAN_RSS_MAX_ITEMS_PER_ROUTE,
  GUARDIAN_IMAGE_RECOVERY_ROUTES,
  guardianPreviewForArticleFromFeed,
  guardianRssImageViewFromFeeds, parseGuardianFeed, recoverGuardianRssImage, scheduledGuardianRouteKeys,
  selectGuardianPreviewCandidate, storedGuardianRssRoutes,
} from './guardian';
export type {
  GuardianPreviewCandidate, GuardianPreviewLookup, GuardianRouteFeed, GuardianRouteKey,
  GuardianRssArticleImageEvidence, GuardianRssCandidateEvidence, GuardianRssImageView, GuardianRssRecovery,
} from './guardian';
export { displayTitleNeuronRates };
export { mediaDeterministicRelevanceFilter } from './relevance';

export async function reconcileHomepageLatestSixAfterSourceCommit(
  reconcile: () => Promise<unknown>, context: {
    run_id: string; source_key: string; route_key?: string;
  },
): Promise<void> {
  try { await reconcile(); }
  catch {
    console.warn(JSON.stringify({ event: 'homepage_latest_six_reconcile_failed',
      run_id: context.run_id, source_key: context.source_key,
      ...(context.route_key ? { route_key: context.route_key } : {}) }));
  }
}

function exactAliasInByline(byline: string, alias: string): boolean {
  const normalise = (value: string): string => value.normalize('NFKC')
    .replace(/\s+/g, ' ').trim().toLocaleLowerCase('en-GB');
  const escaped = normalise(alias).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}(?=$|[^\\p{L}\\p{N}])`, 'u')
    .test(normalise(byline));
}

function guardianAuthorRules(rules: AuthorRule[], routeKey: GuardianRouteKey,
  byline: string | null): AuthorRule[] {
  const profileRule = guardianProfileRule(rules, routeKey);
  if (guardianRouteKind(routeKey) === 'author_profile' && !profileRule) {
    throw new ScanError('guardian_profile_author_rule_missing');
  }
  const matches = new Map<string, AuthorRule>();
  if (profileRule) matches.set(profileRule.author_key, profileRule);
  if (byline) {
    for (const rule of rules) {
      if (rule.byline_aliases.some(alias => exactAliasInByline(byline, alias))) {
        matches.set(rule.author_key, rule);
      }
    }
  }
  return [...matches.values()].sort((left, right) => left.author_key.localeCompare(right.author_key));
}

export function evaluateGuardianArticle(rules: AuthorRule[], routeKey: GuardianRouteKey,
  article: Pick<DiscoveredArticle, 'author' | 'title' | 'canonical_url' | 'categories'>): {
    matchedRules: AuthorRule[];
    accepted: boolean;
  } {
  const matchedRules = guardianAuthorRules(rules, routeKey, article.author);
  const alwaysIncluded = matchedRules.some(rule => rule.inclusion_policy === 'always_include');
  const accepted = !guardianRouteRequiresRelevance(routeKey) || alwaysIncluded ||
    mediaDeterministicRelevanceFilter.evaluate({ title: article.title,
      canonical_url: article.canonical_url, categories: article.categories }).relevant;
  return { matchedRules, accepted };
}

type ExistingMetadataState = {
  id: number; title: string; source_key: string;
  observed_hash: string;
  canonical_url_hash: string;
  og_image_url: string | null;
  author: string | null;
  published_at: string | null;
  image_policy: string;
  publisher_attribution_source: string;
  preview_metadata_checked_at: string | null;
};

const PREVIEW_RECHECK_SENTINEL = '1970-01-01T00:00:00.000Z';
const INLINE_METADATA_LIMIT = 3;

export type DisplayTitleAiRuntime = {
  binding: Ai;
  model: string;
  maximum_requests_per_run: number;
  daily_neuron_budget: number;
  account_free_neurons_per_day: number;
  maximum_titles_per_request: number;
};

type ClaimedTitleArticle = {
  id: number;
  title: string;
  author: string | null;
  updated_at: string;
};

async function claimEligibleTitleArticle(db: D1Database, sourceKey: string,
  article: DiscoveredArticle, claimedAt: string): Promise<ClaimedTitleArticle | null> {
  return db.prepare(`UPDATE media_articles SET ai_title_attempted_at = ?
    WHERE canonical_url_hash = ?
      AND source_key = ?
      AND status IN ('pending', 'approved')
      AND ${admissionOpenSql('media_articles.canonical_url_hash')}
      AND display_title IS NULL
      AND ai_title_suggestion IS NULL
      AND ai_title_suggestion_state IS NULL
      AND ai_title_attempted_at IS NULL
      AND ${publisherAdmissionSql([article.canonical_url, article.original_url, ...(article.publisher_resolved_urls ?? [])])}
      AND length(title) > ?
    RETURNING id, title, author, updated_at`).bind(claimedAt, article.canonical_url_hash, sourceKey,
      DISPLAY_TITLE_AI_THRESHOLD)
    .first<ClaimedTitleArticle>();
}

async function releaseUnusedTitleClaim(db: D1Database, id: number,
  claimedAt: string): Promise<void> {
  await db.prepare(`UPDATE media_articles SET ai_title_attempted_at = NULL
    WHERE id = ? AND ai_title_attempted_at = ? AND ai_title_suggestion IS NULL`)
    .bind(id, claimedAt).run();
}

async function generateDisplayTitleSuggestions(db: D1Database, source: Source,
  articles: DiscoveredArticle[], runtime: DisplayTitleAiRuntime): Promise<boolean> {
  // Automatic inference remains explicitly limited to the two already-authorised sources.
  // Other metadata-only sources may use the authenticated editorial generation path, but a
  // routine discovery observation must not itself spend AI budget.
  if (!['air-quality-news', 'the-guardian'].includes(source.source_key) ||
      !permitsAi(source, 'metadata')) return false;
  const localBudget = new LocalRequestBudget(runtime.maximum_requests_per_run);
  const ledger = new D1DisplayTitleNeuronLedger(db, runtime.maximum_titles_per_request);
  const provider = new WorkersAiDisplayTitleProvider(runtime.binding, runtime.model);
  let displayTitleChanged = false;

  for (const article of articles) {
    const articleHosts = [article.canonical_url, article.original_url,
      ...(article.publisher_resolved_urls ?? [])].map(publisherHostname);
    if ((await blockedPublisherHosts(db, articleHosts)).size) continue;
    const claimedAt = new Date().toISOString();
    let claimed: ClaimedTitleArticle | null;
    try {
      claimed = await claimEligibleTitleArticle(db, source.source_key, article, claimedAt);
    } catch {
      console.warn(JSON.stringify({ event: 'display_title_ai_claim_failed',
        article_hash: article.canonical_url_hash }));
      return displayTitleChanged;
    }
    if (!claimed) continue;

    const outcome = await suggestDisplayTitlePermitted(source, {
      publisher: source.name,
      title: claimed.title,
      title_context: article.title_context,
      author: claimed.author ?? article.author,
      categories: article.categories,
    }, provider, localBudget, ledger, `display-title:${claimed.id}`,
    runtime.daily_neuron_budget, runtime.account_free_neurons_per_day,
    runtime.maximum_titles_per_request);
    if (outcome.status === 'skipped') {
      // A duplicate durable request means an earlier inference was already admitted; retaining
      // the claim prevents a replay from sending it again. Other pre-inference skips may retry.
      if (outcome.reason !== 'duplicate_request') {
        try { await releaseUnusedTitleClaim(db, claimed.id, claimedAt); }
        catch {
          console.warn(JSON.stringify({ event: 'display_title_ai_claim_release_failed',
            article_id: claimed.id }));
        }
      }
      console.info(JSON.stringify({ event: 'display_title_ai_skipped', article_id: claimed.id,
        reason: outcome.reason }));
      if (outcome.reason === 'local_budget' || outcome.reason === 'storage_failure') {
        return displayTitleChanged;
      }
      continue;
    }
    if (outcome.status === 'failed') {
      console.warn(JSON.stringify({ event: 'display_title_ai_failed', article_id: claimed.id,
        reason: outcome.reason }));
      continue;
    }

    try {
      const acceptedAt = new Date().toISOString();
      const stored = await db.prepare(`UPDATE media_articles SET
        display_title = ?, display_title_origin = 'ai',
        ai_title_suggestion = ?, ai_title_suggestion_state = 'accepted',
        ai_title_model = ?, ai_title_prompt_version = ?, ai_title_generated_at = ?,
        ai_title_decided_at = ?, updated_at = ?
        WHERE id = ? AND ai_title_attempted_at = ? AND title = ? AND updated_at = ?
          AND ${publisherAdmissionSql([article.canonical_url, article.original_url, ...(article.publisher_resolved_urls ?? [])])}
          AND status IN ('pending', 'approved')
          AND display_title IS NULL AND ai_title_suggestion IS NULL
          AND ai_title_suggestion_state IS NULL
        RETURNING id`).bind(outcome.title, outcome.title, outcome.provenance.model,
          outcome.provenance.version, outcome.provenance.generated_at, acceptedAt,
          acceptedAt, claimed.id, claimedAt, claimed.title, claimed.updated_at).first<{ id: number }>();
      if (stored) displayTitleChanged = true;
      else {
        console.warn(JSON.stringify({ event: 'display_title_ai_store_skipped',
          article_id: claimed.id }));
      }
    } catch {
      console.warn(JSON.stringify({ event: 'display_title_ai_store_failed',
        article_id: claimed.id }));
    }
  }
  return displayTitleChanged;
}

export function publisherDiscoveryRouteConfigured(source: Source, routeKey: string, rules: AuthorRule[]): boolean {
  if (NEWS_INDEX_SOURCE_KEYS.includes(source.source_key)) return configuredNewsIndexRoute(source) === routeKey;
  switch (source.source_key) {
    case 'air-quality-news': return routeKey === 'air-quality-news';
    case 'the-guardian': return configuredGuardianRouteKeys(source).includes(routeKey as GuardianRouteKey) &&
      (guardianRouteKind(routeKey as GuardianRouteKey) !== 'author_profile' ||
        Boolean(guardianProfileRule(rules, routeKey as GuardianRouteKey)));
    case 'clean-air-fund': return routeKey === CLEAN_AIR_FUND_INDEX_ROUTE_KEY && Boolean(configuredCleanAirFundIndex(source)) ||
      routeKey === CLEAN_AIR_FUND_RESOURCES_ROUTE_KEY && Boolean(configuredCleanAirFundResources(source));
    case 'communities-against-woodsmoke': return routeKey === CAWS_INDEX_ROUTE_KEY && Boolean(configuredCawsIndex(source));
    case 'dsawsp': return Boolean(configuredDsawspIndex(source));
    case 'ncas': return configuredNcasRouteKeys(source).includes(routeKey as NcasRouteKey);
    case FAMILIES_FOR_CLEAN_AIR_SOURCE_KEY: return routeKey === FAMILIES_FOR_CLEAN_AIR_INDEX_ROUTE_KEY &&
      Boolean(configuredFamiliesForCleanAirIndex(source));
    case GLOBAL_ACTION_PLAN_SOURCE_KEY: return routeKey === GLOBAL_ACTION_PLAN_INDEX_ROUTE_KEY &&
      Boolean(configuredGlobalActionPlanIndex(source));
    default: return configuredPublisherRssRouteKeys(source).includes(routeKey);
  }
}

export function publisherDiscoveryRules(source: Source, routeKey: string,
  article: DiscoveredArticle, rules: AuthorRule[]): AuthorRule[] | null {
  const sourceKey = source.source_key;
  if (!newsIndexSourceMatches(article.original_url, source) ||
      !newsIndexSourceMatches(article.canonical_url, source)) return null;
  if (!publisherRssArticleAllowed(sourceKey, article)) return null;
  const guardianEvaluation = sourceKey === 'the-guardian' && routeKey
    ? evaluateGuardianArticle(rules, routeKey as GuardianRouteKey, article) : null;
  const matchedRules = guardianEvaluation?.matchedRules ?? [];
  const relevanceTitle = normalisePublisherHeadline(article.title, verifiedPublisherName(source));
  const publisherRelevant = [
    'air-quality-news', 'the-guardian', 'mums-for-lungs', 'dsawsp',
    'communities-against-woodsmoke', 'ncas', 'clean-air-fund',
    'healthy-air-coalition', 'breathe-london-communities',
  ].includes(sourceKey) ||
    mediaDeterministicRelevanceFilter.evaluate({ title: relevanceTitle,
      canonical_url: article.canonical_url, categories: article.categories }).relevant ||
    (sourceKey === GLOBAL_ACTION_PLAN_SOURCE_KEY &&
      hasGlobalActionPlanAirQualityTag(article.categories));
  return (guardianEvaluation && !guardianEvaluation.accepted) || !publisherRelevant ? null : matchedRules;
}

async function resolveDiscoveryMetadata(db: D1Database, source: Source, articles: DiscoveredArticle[],
  existing: Map<string, ExistingMetadataState>, activeHolds: Set<string>, now: string): Promise<{
    blocked: Set<string>; seeds: Parameters<typeof seedArticleMetadataWork>[1];
  }> {
  const blocked = new Set<string>();
  const seeds: Parameters<typeof seedArticleMetadataWork>[1] = [];
  let inline = 0;
  const dedicatedNewsIndex = NEWS_INDEX_SOURCE_KEYS.includes(source.source_key);
  for (const article of articles) {
    const hash = article.canonical_url_hash;
    if (activeHolds.has(hash) || publisherAdmissionEvidence(article, true, now).deferred) continue;
    const stored = existing.get(hash);
    if (dedicatedNewsIndex && stored && stored.source_key !== source.source_key) continue;
    const publisher = verifiedPublisherName(source);
    const acquiredTitle = article.title;
    const cleanTitle = normalisePublisherHeadline(acquiredTitle, publisher, article.explicit_publisher_headline);
    // Keep unverified new publisher-native wording until the bounded article
    // lookup can confirm whether a trailing publication name is site branding.
    article.title = acquiredTitle;
    if (publisher) article.publisher = publisher;
    const substackPublicArticle = isSubstackPublisherDomain(source) &&
      isPublicSubstackArticleUrl(article.canonical_url, source);
    if (substackPublicArticle && (!stored || stored.publisher_attribution_source === 'unknown')) {
      article.publisher_attribution_source = 'unknown';
    }
    const recheck = ['communities-against-woodsmoke', FAMILIES_FOR_CLEAN_AIR_SOURCE_KEY].includes(source.source_key) &&
      stored?.preview_metadata_checked_at === PREVIEW_RECHECK_SENTINEL;
    if (!permitsPublisherHtml(source) || stored && !permitsImageMetadata(source.image_policy, stored.image_policy)) continue;
    if (source.source_key === 'dsawsp') {
      // This index already read each article's bounded metadata prefix.
      seeds.push({ hash, status: article.author && article.published_at && article.preview_url
        ? 'complete' : 'partial', force: true });
      continue;
    }
    const image = article.preview_url ?? stored?.og_image_url ?? null;
    const author = article.author ?? stored?.author ?? null;
    const date = article.published_at ?? stored?.published_at ?? null;
    const titleNeedsVerification = cleanTitle !== acquiredTitle;
    const needsSubstackAttribution = substackPublicArticle &&
      (!stored || stored.publisher_attribution_source === 'unknown');
    if (image && author && date && !titleNeedsVerification && !recheck && !needsSubstackAttribution) continue;

    if (stored && !recheck || inline >= INLINE_METADATA_LIMIT) {
      seeds.push({ hash, status: 'pending', fresh: !stored,
        force: Boolean(recheck || needsSubstackAttribution) });
      continue;
    }
    inline++;
    const urls: string[] = [];
    try {
      const metadata = await resolvePublisherMetadata(db, null, article, source,
        { title: acquiredTitle, author, published_at: date, image_url: image,
          display_title: article.display_title, fresh: !stored },
        url => urls.push(url));
      article.publisher = metadata.publisher ?? article.publisher;
      if (substackPublicArticle) article.publisher_attribution_source =
        metadata.publisher_attribution_source ?? 'unavailable';
      const observed = publisherAdmissionEvidence({ published_at: metadata.published_at,
        publisher_restriction: metadata.publisher_restriction }, true, now);
      if (observed.deferred) {
        article.publisher_restriction = metadata.publisher_restriction;
        if (observed.futureAt) article.published_at = observed.date;
        if (metadata.publisher_restriction && metadata.title) article.title = metadata.title;
        continue;
      }
      if (!stored) {
        const explicitHeadline = metadata.explicit_headline ?? article.explicit_publisher_headline;
        article.title = verifiedPublisherHeadline(acquiredTitle,
          metadata.publisher ?? publisher, explicitHeadline, metadata.verified_headline);
      }
      article.author ??= metadata.author;
      article.published_at ??= metadata.published_at;
      if (!article.preview_url && !image) {
        article.preview_url = metadata.image_url;
        article.image_platform_provenance = metadata.image_platform_provenance;
      }
      if (!article.display_title && metadata.compact_title) {
        article.display_title = metadata.compact_title;
        article.display_title_origin = 'publisher';
      }
      if (!image) article.preview_metadata_checked_at = metadata.checked_at;
      const imageDiagnostic = !image && !article.preview_url ? classifyImageDiagnostic({
        code: metadata.image_error ?? 'preview_image_metadata_missing',
        requestHost: metadata.image_request_host ?? new URL(article.canonical_url).hostname,
        rejectedHost: metadata.image_rejected_host, extractionMethod: metadata.image_extraction_method,
        upstreamStatus: metadata.image_upstream_status,
      }) : null;
      seeds.push({ hash, status: observedMetadataOutcome({
        author: article.author ?? author, published_at: article.published_at ?? date,
        preview_url: article.preview_url ?? image,
      }, metadata), force: true, fresh: !stored,
        ...(imageDiagnostic ? { imageDiagnostic, imageDiagnosticCheckedAt: metadata.checked_at } : {}) });
    } catch (error) {
      if (error instanceof HttpError && error.message.startsWith('publisher_domain_blocked:')) {
        blocked.add(hash);
        continue;
      }
      const imageDiagnostic = !image ? classifyImageDiagnostic({
        code: error instanceof ScanError ? error.code : error instanceof HttpError ? error.message : null,
        requestHost: new URL(article.canonical_url).hostname, extractionMethod: 'article_head',
      }) : null;
      seeds.push({ hash, status: publisherMetadataFailure(error), force: true, fresh: !stored,
        ...(imageDiagnostic ? { imageDiagnostic, imageDiagnosticCheckedAt: now } : {}) });
    } finally {
      article.publisher_resolved_urls = [...new Set([...(article.publisher_resolved_urls ?? []), ...urls])];
    }
  }
  return { blocked, seeds };
}

function scanFailureCategory(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (/D1_ERROR|SQLITE_|database|sql execution/i.test(message)) return 'database';
  if (/cpu time|memory limit|resource limit|out of memory/i.test(message)) return 'resource';
  if (/timeout|timed out|abort/i.test(message)) return 'timeout';
  if (/fetch failed|network|connection/i.test(message)) return 'network';
  if (error instanceof TypeError) return 'type_error';
  return 'unexpected';
}


type SafeD1Failure = { reason: string; sqlite_code: string | null };

// D1 exceptions can embed SQL text and parameter values. Never log or persist
// an unfiltered message, stack, or cause. Only emit fixed, allow-listed labels.
export function safeD1Failure(error: unknown): SafeD1Failure {
  const messages: string[] = [];
  const visited = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current && !visited.has(current); depth++) {
    visited.add(current);
    if (typeof current !== 'object') break;
    const record = current as { message?: unknown; cause?: unknown; code?: unknown };
    if (typeof record.message === 'string') messages.push(record.message);
    if (typeof record.code === 'string') messages.push(record.code);
    current = record.cause;
  }
  const evidence = messages.join(' ');
  const sqliteMatch = /\bSQLITE_(?:CONSTRAINT(?:_[A-Z_]+)?|BUSY(?:_[A-Z_]+)?|LOCKED|ERROR|RANGE|TOOBIG|FULL|NOMEM|INTERRUPT|MISUSE)\b/i.exec(evidence);
  const patterns: ReadonlyArray<readonly [RegExp, string]> = [
    [/too many (?:sql )?variables|too many bound parameters/i, 'too_many_variables'],
    [/too many terms in compound select/i, 'too_many_compound_terms'],
    [/expression tree is too (?:large|deep)/i, 'expression_tree_limit'],
    [/parser stack overflow/i, 'parser_stack_overflow'],
    [/statement too long|sql statement too long/i, 'statement_too_long'],
    [/incorrect number of bindings|wrong number of (?:parameter bindings|bindings|parameters)|expected \d+ (?:bindings|parameters)/i, 'binding_count'],
    [/bind or column index out of range/i, 'binding_range'],
    [/foreign key constraint failed/i, 'foreign_key_constraint'],
    [/unique constraint failed/i, 'unique_constraint'],
    [/not null constraint failed/i, 'not_null_constraint'],
    [/check constraint failed/i, 'check_constraint'],
    [/constraint failed/i, 'constraint'],
    [/database is locked|SQLITE_LOCKED/i, 'database_locked'],
    [/database is busy|SQLITE_BUSY/i, 'database_busy'],
    [/no such column/i, 'missing_column'],
    [/no such table/i, 'missing_table'],
    [/no such function/i, 'missing_function'],
    [/no such index/i, 'missing_index'],
    [/misuse of aggregate/i, 'aggregate_misuse'],
    [/ambiguous column name/i, 'ambiguous_column'],
    [/datatype mismatch/i, 'datatype_mismatch'],
    [/database or disk is full/i, 'database_full'],
    [/out of memory/i, 'out_of_memory'],
    [/cpu time|cpu usage|cpu limit/i, 'cpu_limit'],
    [/timed out|timeout/i, 'timeout'],
    [/syntax error/i, 'sql_syntax'],
    [/incomplete input/i, 'incomplete_input'],
  ];
  const reason = patterns.find(([pattern]) => pattern.test(evidence))?.[1] ?? 'unclassified';
  return { reason, sqlite_code: sqliteMatch?.[0].toUpperCase() ?? null };
}

export async function runSourceScan(db: D1Database, sourceKey: string, routeKey: string | undefined,
  messageId: string, attempt: number, displayTitleAi?: DisplayTitleAiRuntime,
  enqueueSyndication?: (hashes: string[]) => Promise<void>): Promise<void> {
  const runId = crypto.randomUUID();
  const started = new Date().toISOString();
  // Resolve the FK inside SQL, so malformed/unknown source messages can still have diagnostics.
  await db.prepare(`INSERT INTO media_discovery_runs
    (id, source_key, discovery_route_key, queue_message_id, attempt, started_at, status, updated_at)
    VALUES (?, (SELECT source_key FROM media_sources WHERE source_key = ?), ?, ?, ?, ?, 'running', ?)`)
    .bind(runId, sourceKey, routeKey ?? null, messageId, attempt, started, started).run();
  let seen = 0;
  let invalid = 0;
  let filtered = 0;
  let stage = 'load_source';
  let batchDiagnostic: {
    accepted_articles: number; new_articles: number;
    existing_articles: number; statements: number;
  } | null = null;
  try {
    const source = await loadSource(db, sourceKey);
    if (!source || !source.enabled) {
      await finishRun(db, runId, 'skipped', 0, 0, 0,
        source ? 'source_disabled_or_deferred' : 'unknown_source');
      return;
    }

    // A source may own several independently permitted domains. Skip the whole
    // scan only when all of them are blocked; actual fetch and article URLs are
    // still checked below against current D1 decisions.
    const sourceDomains = [...new Set(publisherDomains(source))];
    if ((await blockedPublisherHosts(db, sourceDomains)).size === sourceDomains.length) {
      await finishRun(db, runId, 'skipped', 0, 0, 0, 'publisher_domain_blocked');
      return;
    }
    const resolvedTargets = new Map<string, Set<string>>();
    const guardedFetcher: typeof fetch = async (input, init) => {
      const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      try { await requirePublisherDomainAllowed(db, target); }
      catch (error) {
        if (error instanceof HttpError && error.message.startsWith('publisher_domain_blocked:')) {
          throw new ScanError('publisher_domain_blocked');
        }
        throw error;
      }
      const chain = resolvedTargets.get(target) ?? new Set([target]);
      resolvedTargets.set(target, chain);
      const response = await fetch(input, init);
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('Location');
        if (location) {
          try {
            const next = new URL(location, target).href;
            chain.add(next); resolvedTargets.set(next, chain);
          } catch { /* Existing adapters reject malformed redirect locations. */ }
        }
      }
      return response;
    };
    stage = 'fetch_feed';
    let result: { articles: DiscoveredArticle[]; items_seen: number; items_invalid: number };
    let rules: AuthorRule[] = [];
    const newsIndexRoute = configuredNewsIndexRoute(source);
    if (sourceKey === 'air-quality-news' && routeKey === undefined) {
      result = await discoverAqn(source, guardedFetcher);
    } else if (sourceKey === 'the-guardian' && routeKey &&
        configuredGuardianRouteKeys(source).includes(routeKey as GuardianRouteKey)) {
      rules = await loadAuthorRules(db, sourceKey);
      if (guardianRouteKind(routeKey as GuardianRouteKey) === 'author_profile' &&
          !guardianProfileRule(rules, routeKey as GuardianRouteKey)) {
        await finishRun(db, runId, 'skipped', 0, 0, 0,
          'guardian_profile_author_rule_disabled_or_missing');
        return;
      }
      result = await discoverGuardian(source, routeKey, guardedFetcher);
    } else if (sourceKey === 'clean-air-fund' &&
        routeKey === CLEAN_AIR_FUND_INDEX_ROUTE_KEY &&
        configuredCleanAirFundIndex(source)) {
      result = await discoverCleanAirFund(source, guardedFetcher);
    } else if (sourceKey === 'clean-air-fund' &&
        routeKey === CLEAN_AIR_FUND_RESOURCES_ROUTE_KEY &&
        configuredCleanAirFundResources(source)) {
      result = await discoverCleanAirFundResources(source, guardedFetcher);
    } else if (sourceKey === 'communities-against-woodsmoke' &&
        routeKey === CAWS_INDEX_ROUTE_KEY &&
        configuredCawsIndex(source)) {
      result = await discoverCaws(source, guardedFetcher);
    } else if (sourceKey === 'dsawsp' && routeKey && configuredDsawspIndex(source)) {
      result = await discoverDsawsp(source, guardedFetcher);
    } else if (sourceKey === 'ncas' && routeKey &&
        configuredNcasRouteKeys(source).includes(routeKey as NcasRouteKey)) {
      result = await discoverNcas(source, routeKey as NcasRouteKey, guardedFetcher);
    } else if (sourceKey === FAMILIES_FOR_CLEAN_AIR_SOURCE_KEY &&
        routeKey === FAMILIES_FOR_CLEAN_AIR_INDEX_ROUTE_KEY &&
        configuredFamiliesForCleanAirIndex(source)) {
      result = await discoverFamiliesForCleanAir(source, guardedFetcher);
    } else if (sourceKey === GLOBAL_ACTION_PLAN_SOURCE_KEY &&
        routeKey === GLOBAL_ACTION_PLAN_INDEX_ROUTE_KEY && configuredGlobalActionPlanIndex(source)) {
      result = await discoverGlobalActionPlan(source, guardedFetcher);
    } else if (newsIndexRoute && routeKey === newsIndexRoute) {
      result = await discoverNewsIndex(source, routeKey, guardedFetcher);
    } else if (routeKey && configuredPublisherRssRouteKeys(source).includes(routeKey)) {
      result = await discoverPublisherRss(source, routeKey, guardedFetcher);
    } else {
      await finishRun(db, runId, 'skipped', 0, 0, 0, 'unsupported_adapter_or_route');
      return;
    }

    for (const article of result.articles) {
      const resolved = resolvedTargets.get(article.canonical_url);
      if (resolved && !article.publisher_resolved_urls) article.publisher_resolved_urls = [...resolved];
    }
    seen = result.items_seen;
    invalid = result.items_invalid;
    if (seen > 0 && result.articles.length === 0) throw new ScanError('no_valid_feed_entries');
    stage = 'filter_articles';
    const unique = new Map(result.articles.map(article => [article.canonical_url_hash, article]));
    const now = new Date().toISOString();
    const statements: D1PreparedStatement[] = [];
    let acceptedArticles: DiscoveredArticle[] = [];
    const blockedHosts = await blockedPublisherHosts(db,
      result.articles.flatMap(article => [article.canonical_url, article.original_url,
        ...(article.preview_url ? [article.preview_url] : [])].map(publisherHostname)));
    const acceptedRules = new Map<string, AuthorRule[]>();
    // AQN and generic publisher routes remain at <=20 items; Guardian is <=10 per route.
    // At most article, possible-duplicate hold and provider-evidence statements per item remain
    // below D1's batch bound, and their stable order makes an earlier same-batch insert visible.
    for (const article of unique.values()) {
      if (isSubstackPublisherDomain(source) && !isPublicSubstackArticleUrl(article.canonical_url, source)) {
        filtered++;
        continue;
      }
      if (blockedHosts.has(publisherHostname(article.canonical_url)) ||
          blockedHosts.has(publisherHostname(article.original_url))) {
        filtered++;
        continue;
      }
      if (article.preview_url && blockedHosts.has(publisherHostname(article.preview_url))) {
        article.preview_url = null;
        article.image_platform_provenance = null;
      }
      const matchedRules = publisherDiscoveryRules(source, routeKey ?? sourceKey, article, rules);
      if (!matchedRules) { filtered++; continue; }
      acceptedArticles.push(article);
      acceptedRules.set(article.canonical_url_hash, matchedRules);
    }
    stage = 'article_metadata';
    const observedHashes = acceptedArticles.map(article => article.canonical_url_hash);
    const existing = new Map(observedHashes.length === 0 ? [] : (await db.prepare(`
      WITH requested(hash) AS (SELECT value FROM json_each(?))
      SELECT a.id, a.title, a.source_key, requested.hash AS observed_hash, a.canonical_url_hash,
        a.og_image_url, a.author, a.published_at, a.image_policy, a.preview_metadata_checked_at,
        a.publisher_attribution_source
      FROM requested JOIN media_articles a ON a.canonical_url_hash = requested.hash
      UNION ALL
      SELECT a.id, a.title, a.source_key, requested.hash AS observed_hash, a.canonical_url_hash,
        a.og_image_url, a.author, a.published_at, a.image_policy, a.preview_metadata_checked_at,
        a.publisher_attribution_source
      FROM requested JOIN media_article_identity_aliases alias ON alias.canonical_url_hash = requested.hash
      JOIN media_articles a ON a.id = alias.article_id`)
      .bind(JSON.stringify(observedHashes)).all<ExistingMetadataState>()).results
      .map(row => [row.observed_hash, row] as const));
    const activeHoldOwners = new Map(observedHashes.length === 0 ? [] : (await db.prepare(`
      WITH requested(hash) AS (SELECT value FROM json_each(?))
      SELECT d.canonical_url_hash AS observed_hash, d.source_key FROM requested
      JOIN ${ADMISSION_TABLE} d ON d.canonical_url_hash = requested.hash AND d.released_at IS NULL
      UNION ALL
      SELECT requested.hash AS observed_hash, d.source_key FROM requested
      JOIN media_article_identity_aliases alias ON alias.canonical_url_hash = requested.hash
      JOIN media_articles a ON a.id = alias.article_id
      JOIN ${ADMISSION_TABLE} d ON d.canonical_url_hash = a.canonical_url_hash AND d.released_at IS NULL`)
      .bind(JSON.stringify(observedHashes)).all<{ observed_hash: string; source_key: string }>()).results
      .map(row => [row.observed_hash, row.source_key] as const));
    const activeHolds = new Set(activeHoldOwners.keys());
    const occupied = [...existing.entries()].filter(([hash, row]) => !activeHolds.has(hash) &&
      publisherAdmissionEvidence(row, true, now).deferred);
    if (occupied.length) {
      const legacyHolds = await articleAdmissions(db, occupied.map(([, row]) => row.id));
      for (const [hash, row] of occupied) if (legacyHolds.get(row.id)) activeHolds.add(hash);
    }
    const metadata = await resolveDiscoveryMetadata(db, source, acceptedArticles, existing, activeHolds, now);
    filtered += metadata.blocked.size;
    acceptedArticles = acceptedArticles.filter(article => !metadata.blocked.has(article.canonical_url_hash));
    const currentBlocked = await blockedPublisherHosts(db,
      acceptedArticles.flatMap(article => [article.canonical_url, article.original_url,
        ...(article.publisher_resolved_urls ?? [])].map(publisherHostname)));
    acceptedArticles = acceptedArticles.filter(article => {
      const blocked = [article.canonical_url, article.original_url, ...(article.publisher_resolved_urls ?? [])]
          .some(url => currentBlocked.has(publisherHostname(url)));
      if (blocked) filtered++;
      return !blocked;
    });
    stage = 'prepare_persistence';
    const providerKey = newsIndexRoute || ['dsawsp', 'communities-against-woodsmoke', 'ncas', 'clean-air-fund',
      GLOBAL_ACTION_PLAN_SOURCE_KEY, FAMILIES_FOR_CLEAN_AIR_SOURCE_KEY].includes(sourceKey)
      ? 'publisher_web_index' : 'publisher_rss';
    const releaseObservations: DiscoveredArticle[] = [];
    acceptedArticles = acceptedArticles.filter(article => {
      const hash = article.canonical_url_hash;
      const stored = existing.get(hash);
      const heldBy = activeHoldOwners.get(hash) ?? stored?.source_key;
      if (newsIndexRoute && activeHolds.has(hash) &&
          (heldBy !== sourceKey || stored && stored.source_key !== sourceKey)) {
        // Its existing source still owns acquisition and release.
        if (stored) statements.push(persistDiscoveryEvidence(db, source, providerKey, newsIndexRoute, article, [], null, now));
        return false;
      }
      const deferred = recordAdmission(db, source, article, providerKey, routeKey ?? sourceKey, true, now);
      if (deferred) { statements.push(deferred); return false; }
      if (publisherAdmissionEvidence(article, true, now).deferred) return false;
      if (activeHolds.has(article.canonical_url_hash)) { releaseObservations.push(article); return false; }
      return true;
    });
    const acceptedHashes = acceptedArticles.map(article => article.canonical_url_hash);
    const existingHashes = new Set(existing.keys());
    for (const article of acceptedArticles) {
      const matchedRules = acceptedRules.get(article.canonical_url_hash) ?? [];
      const publicationRule = publicationAuthorRule(matchedRules);
      const selectedAutoRule = publicationRule?.publication_policy === 'auto_approve'
        ? publicationRule : null;
      const approvalObservationKey = selectedAutoRule
        ? `author-auto:${runId}:${article.canonical_url_hash}` : null;
      const isNewIdentity = !existingHashes.has(article.canonical_url_hash);
      statements.push(persistArticle(db, source, article, matchedRules, approvalObservationKey,
        now, isNewIdentity, 'publisher', undefined, providerKey === 'publisher_rss' ? runId : undefined));
      const possibleDuplicateHold = persistPossibleDuplicateHold(
        db, source, article, matchedRules, now, isNewIdentity,
      );
      if (possibleDuplicateHold) statements.push(possibleDuplicateHold);
      statements.push(persistDiscoveryEvidence(db, source, providerKey, routeKey ?? sourceKey,
        article, matchedRules, approvalObservationKey, now));
    }
    const admitted = new Set(acceptedHashes);
    const metadataSeeds = metadata.seeds.filter(seed => admitted.has(seed.hash) &&
      (!existing.get(seed.hash) || existing.get(seed.hash)?.canonical_url_hash === seed.hash));
    if (metadataSeeds.length) statements.push(seedArticleMetadataWork(db, metadataSeeds, now));
    const eligibleCountSql = (newIdentity: boolean): string => {
      const rows = acceptedArticles.filter(article => existingHashes.has(article.canonical_url_hash) !== newIdentity);
      // Cloudflare D1 limits compound SELECTs to five terms. Build a bounded
      // scalar sum instead, retaining late domain-block admission in the same
      // atomic persistence batch (rather than trusting earlier filter results).
      return rows.length ? `(${rows.map(article =>
        `(CASE WHEN ${publisherAdmissionSql([article.canonical_url, article.original_url,
          ...(article.publisher_resolved_urls ?? [])])} AND ${admissionOpenSql(`'${article.canonical_url_hash}'`)}
          THEN 1 ELSE 0 END)`)
        .join(' + ')})` : '0';
    };
    statements.push(db.prepare(`UPDATE media_discovery_runs SET status = 'succeeded',
      finished_at = ?, updated_at = ?, items_seen = ?, items_inserted = ${eligibleCountSql(true)}, items_updated = ${eligibleCountSql(false)},
      items_invalid = ?, items_filtered = ? WHERE id = ?`).bind(now, now, seen,
        invalid, filtered, runId));
    // D1 batch is atomic: articles, trigger events, evidence and successful run state commit together.
    stage = 'commit_persistence';
    batchDiagnostic = {
      accepted_articles: acceptedArticles.length,
      new_articles: acceptedArticles.filter(article =>
        !existingHashes.has(article.canonical_url_hash)).length,
      existing_articles: acceptedArticles.filter(article =>
        existingHashes.has(article.canonical_url_hash)).length,
      statements: statements.length,
    };
    const ruleStatements = providerKey === 'publisher_rss' && source.publication_policy === 'manual'
      ? await prospectiveSyndicationStatements(db, runId, acceptedArticles.filter(article =>
        !existingHashes.has(article.canonical_url_hash) &&
        publicationAuthorRule(acceptedRules.get(article.canonical_url_hash) ?? [])?.publication_policy !== 'auto_approve'))
      : [];
    try { await db.batch([...statements, ...ruleStatements]); }
    catch (error) {
      if (!ruleStatements.length) throw error;
      const committed = await db.prepare(`SELECT 1 FROM media_discovery_runs
        WHERE id = ? AND status = 'succeeded'`).bind(runId).first();
      if (!committed) {
        console.warn(JSON.stringify({ event: 'syndication_prospective_batch_failed', run_id: runId }));
        await db.batch(statements);
      }
    }
    for (const listing of releaseObservations.slice(0, 2)) {
      try { await recheckPublisherAdmission(db, listing.canonical_url_hash, { listing,
        provenance: { source_key: sourceKey, provider_key: providerKey, route_key: routeKey ?? sourceKey } }); }
      catch { console.warn(JSON.stringify({ event: 'publisher_admission_listing_recheck_failed' })); }
    }
    try { await recordReviewExcerpts(db, sourceKey, acceptedArticles); }
    catch { console.warn(JSON.stringify({ event: 'review_excerpt_unavailable' })); }
    if (enqueueSyndication && acceptedHashes.length) {
      try { await enqueueSyndication(acceptedHashes); }
      catch {
        console.warn(JSON.stringify({ event: 'syndication_metadata_enqueue_failed', run_id: runId }));
        await indexSyndicationHashes(db, acceptedHashes);
      }
    }
    // Body indexing is separately permission-gated and best effort: discovery remains valid if
    // derived-index refresh fails. Feed HTML is never written to durable storage.
    if (source.search_index_policy === 'feed_body_text') {
      for (const article of acceptedArticles) {
        if (await findPublisherDomainBlock(db, publisherHostname(article.canonical_url))) continue;
        if (article.feed_body_html === null || article.feed_body_html === undefined) continue;
        try {
          const row = await db.prepare('SELECT id FROM media_articles WHERE canonical_url_hash = ?')
            .bind(article.canonical_url_hash).first<{ id: number }>();
          if (row) await replaceArticleBodyTerms(db, row.id, source.source_key,
            feedBodySearchTerms(article.feed_body_html));
        } catch {
          console.warn(JSON.stringify({ event: 'article_body_search_index_failed',
            source_key: source.source_key, article_hash: article.canonical_url_hash }));
        }
      }
    } else {
      try { await deleteArticleBodyTerms(db, { source_key: source.source_key }); }
      catch {
        console.warn(JSON.stringify({ event: 'article_body_search_index_revoke_failed',
          source_key: source.source_key }));
      }
    }
    await reconcileHomepageLatestSixAfterSourceCommit(() => reconcileHomepageLatestSix(db), {
      run_id: runId, source_key: sourceKey, route_key: routeKey,
    });
    // Discovery is already committed and authoritative. Title AI is best-effort enrichment;
    // its context remains only in these in-memory feed items and no failure escapes this helper.
    if (displayTitleAi) {
      let displayTitleChanged = false;
      try {
        displayTitleChanged = await generateDisplayTitleSuggestions(
          db, source, acceptedArticles, displayTitleAi,
        );
      } catch {
        console.warn(JSON.stringify({ event: 'display_title_ai_run_failed', run_id: runId }));
      }
      if (displayTitleChanged) {
        await reconcileHomepageLatestSixAfterSourceCommit(() => reconcileHomepageLatestSix(db), {
          run_id: runId, source_key: sourceKey, route_key: routeKey,
        });
      }
    }
  } catch (error) {
    const retry = publisherRssRetry(sourceKey, routeKey, error, attempt);
    const feed = error instanceof ScanError ? error.details.feed : undefined;
    const category = scanFailureCategory(error);
    const d1 = stage === 'commit_persistence' && category === 'database'
      ? safeD1Failure(error) : null;
    const code = error instanceof ScanError ? error.code : 'source_scan_' + stage + '_' +
      category + (d1 && d1.reason !== 'unclassified' ? '_' + d1.reason : '');
    const deterministic = isPublisherRssWork(sourceKey, routeKey) && isDeterministicPublisherRssFailure(code);
    // Never persist publisher HTML, full exception messages or raw URLs.
    // Structured logs retain the run correlation needed for a targeted diagnosis.
    console.error(JSON.stringify({ event: 'source_scan_exception',
      run_id: runId, source_key: sourceKey, route_key: routeKey ?? null,
      queue_message_id: messageId, attempt,
      stage, category, code,
      ...(feed ? { feed, retry_delay_seconds: retry?.delaySeconds ?? null,
        retry_not_before: retry?.notBefore ?? null, retry_reason: retry?.reason ?? null } : {}),
      ...(d1 ? { d1_reason: d1.reason, sqlite_code: d1.sqlite_code,
        batch: batchDiagnostic } : {}),
      exception_type: error instanceof Error
        ? error.name.replace(/[^a-zA-Z0-9_]/g, '').slice(0, 60) : 'unknown' }));
    if (code === 'publisher_domain_blocked') {
      await finishRun(db, runId, 'skipped', seen, invalid, filtered, code);
      return;
    }
    let recordedValidationFailure: true | undefined;
    try {
      await finishRun(db, runId, 'failed', seen, invalid, filtered, code, feed, retry, deterministic);
      if (retry?.publisherNotBefore) {
        const source = await db.prepare(`SELECT canonical_domain FROM media_sources WHERE source_key = ?`)
          .bind(sourceKey).first<{ canonical_domain: string }>();
        if (source?.canonical_domain) {
          await persistPublisherRetryCooldown(db, source.canonical_domain, retry.publisherNotBefore);
        }
      }
      if (deterministic) recordedValidationFailure = true;
    }
    catch { console.error(JSON.stringify({ event: 'run_evidence_unavailable', run_id: runId })); }
    if (error instanceof ScanError) {
      throw new ScanError(code, { ...error.details, retry, run_id: runId,
        recorded_validation_failure: recordedValidationFailure });
    }
    throw error;
  }
}

async function finishRun(db: D1Database, id: string, status: 'failed' | 'skipped',
  seen: number, invalid: number, filtered: number, code: string,
  feed?: FeedFailureDiagnostics, retry?: ScanRetry, deterministic = false): Promise<void> {
  const now = new Date().toISOString();
  const result = await db.prepare(`UPDATE media_discovery_runs SET status = ?, finished_at = ?, updated_at = ?,
    items_seen = ?, items_invalid = ?, items_filtered = ?, error_code = ?,
    feed_diagnostics = ?, retry_not_before = ? WHERE id = ?`)
    .bind(status, now, now, seen, invalid, filtered, code,
      feed || deterministic ? JSON.stringify({ ...feed, retry_delay_seconds: retry?.delaySeconds ?? null,
        retry_reason: retry?.reason ?? null,
        retry_decision: deterministic ? 'next_scheduled_scan' : 'retry' }) : null,
      retry?.notBefore ?? null, id).run();
  if (deterministic && (!result.success || result.meta.changes !== 1)) {
    throw new Error('failed_discovery_run_evidence_not_saved');
  }
}

/** Best-effort bounded evidence for enqueue/unsupported-work failures. D1 outages can only log. */
export async function recordQueueFailure(db: D1Database, code: string,
  messageId: string | null = null, attempt = 1): Promise<void> {
  const now = new Date().toISOString();
  try {
    await db.prepare(`INSERT INTO media_discovery_runs
      (id, queue_message_id, attempt, started_at, finished_at, status, error_code, updated_at)
      VALUES (?, ?, ?, ?, ?, 'failed', ?, ?)`).bind(crypto.randomUUID(), messageId,
        attempt, now, now, code.slice(0, 100), now).run();
  } catch {
    console.error(JSON.stringify({ event: 'queue_evidence_unavailable' }));
  }
}
