import {
  canonicalizeUrl, exactArticleImageEvidenceMatches, HttpError, imageDomainCheckTargets,
  isAolPublisherDomain, isPublicSubstackArticleUrl, isPublisherTenantImageCdnUrl,
  isSubstackInboxUrl, isSubstackPublisherDomain, normaliseArticleAuthorForStorage,
  imagePlatformSiteId, inspectPreviewImageUrl, previewImageProvenance, publisherDomains,
  isSharedPlatformImageUrl, readRemotePreviewImage, RemotePreviewImageError,
  publisherHttpsUrl, requiresImageDomainCheck, type ImagePlatformTenants,
  type DiscoveredArticle, type Source,
} from '@uk-aq-media/core';
import { ScanError } from './rss';
import { parse, serializeOuter, type DefaultTreeAdapterTypes } from 'parse5';
import {
  excludedVisibleImageRegion, extractArticleVisiblePreviewImage, fetchArticleVisiblePreviewImage,
} from './article-visible-image';
import {
  articleAccessGate, articleRegionMarker, hasConsentUiMarker, hasHiddenArticleAttribute, hasUnrelatedMetadataMarker,
  hasVisuallyHiddenClass, isArticleChrome, isArticleChromeTag, isHiddenArticleElement, isMainLandmark,
  isNonRenderedMarkupTag, isSectioningChromeTag, regionMarkerPattern,
} from './article-region';
import { extractDsawspArticlePreviewImage, fetchDsawspArticlePreviewImage } from './dsawsp';
import { extractFamiliesForCleanAirPublishedDate } from './families-for-clean-air-date';
import { fetchPublisherArticleMetadata, type PublisherArticleMetadataTarget } from './article-metadata-fetch';
import { publicationEvidence, publisherPublicationDate } from './publisher-publication-date';
import { passwordFormMarker, protectedHeadline, type PublisherRestriction } from './admission-evidence';
export { publisherPublicationDate } from './publisher-publication-date';

const MAX_HEAD_BYTES = 256 * 1024;
type ArticleIdentity = { canonicalUrl: string; requestedUrl?: string;
  source: Pick<Source, 'source_key' | 'canonical_domain'> };
export type MetadataIdentityDiagnostic = 'metadata_identity_conflict' |
  'metadata_identity_unusable' | 'metadata_identity_slash_verified';
type UrlEvidence = 'exact' | 'slash' | 'conflict' | 'unusable';

type ResponseIdentity = {
  unscoped: boolean;
  canonical: boolean;
  openGraph?: boolean;
  declared: boolean;
  standard: boolean;
  social: boolean;
  twitter: boolean;
  structured?: boolean;
  diagnostic?: MetadataIdentityDiagnostic;
  matches: (value: unknown) => boolean;
};

const HTML_METADATA_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&', apos: "'", bull: '•', cent: '¢', copy: '©', deg: '°', euro: '€',
  gt: '>', hellip: '…', laquo: '«', ldquo: '“', lsquo: '‘', lt: '<', mdash: '—',
  middot: '·', nbsp: ' ', ndash: '–', pound: '£', quot: '"', raquo: '»',
  rdquo: '”', reg: '®', rsquo: '’', trade: '™', yen: '¥',
};

export function decodeHtmlEntities(value: string): string {
  return value.replace(/&(#(?:x[0-9a-f]+|\d+)|[a-z][a-z0-9]+);/gi, (entity, key: string) => {
    if (key[0] !== '#') return HTML_METADATA_ENTITIES[key.toLowerCase()] ?? entity;
    const hexadecimal = key[1]?.toLowerCase() === 'x';
    const codePoint = Number.parseInt(key.slice(hexadecimal ? 2 : 1), hexadecimal ? 16 : 10);
    try {
      return Number.isSafeInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : entity;
    } catch {
      return entity;
    }
  });
}

export function normaliseMetadataText(value: string): string {
  return decodeHtmlEntities(value).replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 1000);
}

function metaAttributes(tag: string): Map<string, string> {
  const attributes = new Map<string, string>();
  const expression = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  for (const match of tag.matchAll(expression)) {
    const name = match[1]?.toLowerCase();
    const value = match[2] ?? match[3] ?? match[4];
    if (name && value !== undefined) attributes.set(name, value);
  }
  return attributes;
}

function jsonLdRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function jsonLdArticleType(value: unknown): boolean {
  const types = (Array.isArray(value) ? value : [value])
    .filter((candidate): candidate is string => typeof candidate === 'string');
  return types.some(type => type.toLowerCase().endsWith('article'));
}

function jsonLdAuthor(value: unknown): string | null {
  const names = (Array.isArray(value) ? value : [value]).flatMap(candidate => {
    if (typeof candidate === 'string') return [candidate];
    const record = jsonLdRecord(candidate);
    return typeof record?.name === 'string' ? [record.name] : [];
  }).map(normaliseMetadataText).filter(Boolean);
  if (!names.length) return null;
  return normaliseMetadataText([...new Set(names)].join(' and ')) || null;
}

type NativeMetadata = {
  explicitHeadline?: string | null;
  verifiedHeadline?: string | null;
  publisher?: string | null;
  author?: string | null;
  publishedAt?: string | null;
  publishedAtConflict?: boolean;
  publishedAtInvalid?: boolean;
  structuredImages?: string[];
  rejectedScope?: boolean;
  declaredScope?: boolean;
  hasArticleScope?: boolean;
  imageScope?: MarkedElement;
};

function text(value: unknown): string | null {
  return typeof value === 'string' ? normaliseMetadataText(value) || null : null;
}

function uniqueValue(values: (string | null | undefined)[]): string | null {
  const distinct = [...new Set(values.filter(Boolean))];
  return distinct.length === 1 ? distinct[0] ?? null : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [value];
}

function recordUrls(value: unknown): unknown[] {
  const record = jsonLdRecord(value);
  return record ? [record['@id'], record.url].filter(entry => entry !== undefined) : [value];
}

function articleUrlEvidence(value: unknown, finalUrl: string, canonical: URL,
  source: ArticleIdentity['source'] | string): UrlEvidence {
  if (typeof value !== 'string') return 'unusable';
  const raw = decodeHtmlEntities(value).trim();
  if (!raw || raw.startsWith('#') || /[\\\s]|%(?![a-f0-9]{2})/i.test(raw)) return 'unusable';
  const rawPath = raw.split(/[?#]/, 1)[0]!;
  if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(rawPath)) return 'unusable';
  try {
    const actual = new URL(raw, finalUrl);
    if (actual.protocol !== 'https:' || actual.username || actual.password || actual.port) return 'unusable';
    if (!publisherHttpsUrl(actual.href, source)) return 'conflict';
    const normalized = new URL(canonicalizeUrl(actual.href, source));
    if (normalized.href === canonical.href) return 'exact';
    const path = normalized.pathname;
    const storedPath = canonical.pathname;
    const shorter = path.length < storedPath.length ? path : storedPath;
    const longer = path.length < storedPath.length ? storedPath : path;
    if (normalized.origin === canonical.origin && normalized.search === canonical.search && shorter !== '/' &&
        !shorter.endsWith('/') && !/%(?:2f|5c|25)/i.test(shorter) && longer === shorter + '/') return 'slash';
    return 'conflict';
  } catch { return 'unusable'; }
}

type ArticleRecord = { node: Record<string, unknown>; urls: unknown[] };

function structuredArticleRecords(htmlHead: string): ArticleRecord[] {
  const records: ArticleRecord[] = [];
  for (const match of htmlHead.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    const attributes = metaAttributes(match[1] ?? '');
    if (attributes.get('type')?.trim().toLowerCase() !== 'application/ld+json') continue;
    let parsed: unknown;
    try { parsed = JSON.parse(match[2] ?? ''); } catch { continue; }

    for (const root of asArray(parsed)) {
      const record = jsonLdRecord(root);
      if (!record) continue;
      for (const node of [record, jsonLdRecord(record.mainEntity), ...asArray(record['@graph']).map(jsonLdRecord)]) {
        if (!node || !jsonLdArticleType(node['@type']) &&
          !asArray(node['@type']).some(type => typeof type === 'string' && /(?:^|[/#])BlogPosting$/i.test(type))) continue;
        const urls = [node.url, node.mainEntityOfPage].filter(value => value !== undefined).flatMap(recordUrls);
        // A fragment-only JSON-LD node ID identifies a node, not a page URL.
        if (node['@id'] !== undefined && !(typeof node['@id'] === 'string' && node['@id'].startsWith('#'))) {
          urls.push(node['@id']);
        }
        records.push({ node, urls });
      }
    }
  }
  return records;
}

function assessResponseIdentity(finalUrl: string | undefined, article: ArticleIdentity | undefined,
  canonicalLinks: unknown[], ogUrls: unknown[], twitterUrls: unknown[], records: ArticleRecord[],
  markedConflict: boolean): ResponseIdentity {
  if (!finalUrl) return { unscoped: true, canonical: false, declared: false, standard: true, social: true, twitter: true,
    matches: () => false };
  const source = article?.source ?? new URL(finalUrl).hostname;
  const canonical = new URL(article?.canonicalUrl ?? canonicalizeUrl(finalUrl, source));
  const grade = (value: unknown) => articleUrlEvidence(value, finalUrl, canonical, source);
  const requested = grade(article?.requestedUrl ?? article?.canonicalUrl ?? finalUrl);
  const final = grade(finalUrl);
  const links = canonicalLinks.map(grade);
  const graph = records.filter(record => record.urls.length).map(record => record.urls.map(grade));
  const equivalent = (signals: UrlEvidence[]) => signals.length > 0 &&
    signals.every(signal => signal === 'exact' || signal === 'slash');
  // The actual response must have traversed only permitted transport and itself
  // be on the stored path or its slash variant. Declarations cannot fix a different path.
  const slashVerified = requested === 'exact' && final === 'slash' &&
    (equivalent(links) || graph.some(equivalent));
  const verified = requested === 'exact' && (final === 'exact' || slashVerified);
  const accepted = (signal: UrlEvidence) => signal === 'exact' || signal === 'slash' && slashVerified;
  const matches = (value: unknown) => verified && accepted(grade(value));
  const og = ogUrls.map(grade);
  const twitter = twitterUrls.map(grade);
  const canonicalMatch = links.length > 0 && links.every(accepted);
  const ogMatch = og.length > 0 && og.every(accepted);
  const twitterMatch = twitter.length > 0 && twitter.every(accepted);
  const conflictingGraph = graph.some(signals => signals.some(accepted) && signals.includes('conflict')) ||
    graph.length > 0 && graph.every(signals => !signals.every(accepted)) && graph.some(signals => signals.includes('conflict'));
  const conflict = markedConflict || requested === 'conflict' || final === 'conflict' ||
    [...links, ...og, ...twitter].includes('conflict') || conflictingGraph;
  const unusable = !verified || [...links, ...og, ...twitter].some(signal => !accepted(signal)) ||
    graph.length > 0 && graph.every(signals => !signals.every(accepted));
  const unscoped = verified && !conflict && !unusable;
  const social = verified && (ogMatch || !og.length && (canonicalMatch || unscoped));
  return { unscoped, matches, canonical: canonicalMatch && verified, openGraph: ogMatch && verified,
    declared: verified && (canonicalMatch || ogMatch),
    standard: verified && (unscoped || canonicalMatch || ogMatch || twitterMatch),
    structured: verified && graph.some(signals => signals.length > 0 && signals.every(accepted)),
    social, twitter: twitter.length ? verified && twitterMatch : social,
    diagnostic: conflict ? 'metadata_identity_conflict' : unusable ? 'metadata_identity_unusable'
      : slashVerified ? 'metadata_identity_slash_verified' : undefined };
}

function structuredArticleMetadata(recordsWithUrls: ArticleRecord[], finalUrl: string | undefined,
  pageTitle: string | null, identity: ResponseIdentity) {
  const matched = recordsWithUrls.filter(record => record.urls.length && record.urls.every(identity.matches))
    .map(record => record.node);
  const anonymous = identity.unscoped && pageTitle ? recordsWithUrls
    .filter(record => !record.urls.length && text(record.node.headline) === pageTitle).map(record => record.node) : [];
  const records = matched.length ? matched : anonymous.length === 1 ? anonymous : [];
  const publishers = records.map(record => {
    const publisher = jsonLdRecord(record.publisher);
    if (publisher?.url && finalUrl) {
      try {
        const page = new URL(finalUrl);
        const site = new URL(String(publisher.url), page);
        if (!publisherHttpsUrl(site.href, page.hostname)) return null;
      } catch { return null; }
    }
    return text(publisher?.name);
  });
  return {
    explicitHeadline: uniqueValue(records.map(record => text(record.headline))),
    verifiedHeadline: uniqueValue(matched.map(record => text(record.headline))),
    publisher: uniqueValue(publishers),
    author: uniqueValue(records.map(record => jsonLdAuthor(record.author))),
    ...publicationEvidence(records.map(record => text(record.datePublished))),
    privateContent: matched.some(record => record.isAccessibleForFree === false || record.isAccessibleForFree === 'false'),
    structuredImages: [...new Set(records.flatMap(record =>
      [...asArray(record.image), ...asArray(record.thumbnailUrl)].flatMap(value => {
        if (typeof value === 'string') return [value];
        const image = jsonLdRecord(value);
        return [image?.url, image?.contentUrl].filter((url): url is string => typeof url === 'string');
      })))],
  };
}

type MarkedElement = DefaultTreeAdapterTypes.Element;
const articleBodyProperty = /(?:^|\s)articlebody(?:\s|$)/i;

function markedArticleMetadata(document: DefaultTreeAdapterTypes.Document,
  expectedTitles: string[], headings: MarkedElement[], identity: ResponseIdentity,
  primaryLandmark?: MarkedElement): NativeMetadata {
  const articleType = /(?:^|[/#])(?:[a-z]*Article|BlogPosting)(?:\s|$)/i;
  const scopes: Array<{ root: MarkedElement; urls: unknown[]; containsArticle: boolean;
    fields: Record<'explicitHeadline' | 'author' | 'publishedAt', string[]>;
    images: string[]; headings: MarkedElement[] }> = [];
  type Scope = typeof scopes[number];
  const stack = document.childNodes.map(node => ({ node, scope: null as Scope | null, nestedEntity: false }));
  while (stack.length) {
    const entry = stack.pop()!;
    const { node } = entry;
    if (!('tagName' in node)) continue;
    const attrs = new Map(node.attrs.map(attr => [attr.name, attr.value]));
    const tag = node.tagName;
    if (isSectioningChromeTag(tag) || isNonRenderedMarkupTag(tag) ||
        hasHiddenArticleAttribute(attrs.get('hidden'), attrs.get('aria-hidden')) ||
        hasVisuallyHiddenClass(attrs.get('class')) ||
        hasUnrelatedMetadataMarker([attrs.get('class'), attrs.get('id')].join(' '))) continue;
    let scope = entry.scope;
    const articleScope = articleType.test(attrs.get('itemtype') ?? '') || tag === 'article' || node === primaryLandmark;
    if (articleScope) {
      // Some pages mark the same article with both an outer microdata container
      // and an inner article element, so recognise the first explicit scope.
      const itemId = attrs.get('itemid');
      const nestedArticle = tag === 'article' && scope?.containsArticle;
      if (!scope || itemId !== undefined || nestedArticle) {
        scope = { root: node, urls: itemId === undefined ? [] : [itemId], containsArticle: tag === 'article',
          fields: { explicitHeadline: [], author: [], publishedAt: [] }, images: [], headings: [] };
        scopes.push(scope);
      } else if (tag === 'article') scope.containsArticle = true;
    }
    if (tag === 'h1') (scope?.headings ?? headings).push(node);
    const nestedEntity = articleScope ? false : entry.nestedEntity;
    const properties = (attrs.get('itemprop') ?? '').toLowerCase().split(/\s+/);
    if (scope) {
      if (!nestedEntity && (properties.includes('url') || properties.includes('mainentityofpage'))) {
        const value = attrs.get('href') ?? attrs.get('content') ?? attrs.get('itemid');
        // The nested entity can declare its URL on a child itemprop=url.
        if (value !== undefined || !attrs.has('itemscope')) scope.urls.push(value);
      }
      const save = (field: keyof Scope['fields'], raw: unknown): void => {
        const value = text(raw);
        if (value) scope.fields[field].push(value);
      };
      if (tag === 'h1' || properties.includes('headline')) {
        save('explicitHeadline', attrs.get('content') ?? markedText(node));
      }
      const byline = /(?:^|\s)(?:byline|article-byline)(?:\s|$)/i.test(attrs.get('class') ?? '');
      if (properties.includes('author') || attrs.get('rel')?.split(/\s+/).includes('author') || byline) {
        const name = markedText(node, properties.includes('author') && attrs.has('itemtype'));
        save('author', attrs.get('content') ?? name.replace(/^by\s+/i, ''));
      }
      if (!nestedEntity && (properties.includes('datepublished') || tag === 'time' &&
          (attrs.has('pubdate') ||
            /(?:^|\s)(?:dt-published|published|publication-date|published-date|article-date)(?:\s|$)/i.test(attrs.get('class') ?? '')))) {
        const datetime = text(attrs.get('datetime'));
        save('publishedAt', publisherPublicationDate(datetime) ? datetime :
          attrs.get('content') ?? (markedText(node) || datetime));
      }
      if (properties.includes('image') || properties.includes('thumbnailurl')) {
        const image = attrs.get('content') ?? attrs.get('src') ?? attrs.get('href');
        if (image) scope.images.push(image);
      }
    }
    // Nested entities such as authors own their URL. mainEntityOfPage may
    // instead carry the article reference on a child property.
    const childEntity = nestedEntity || !articleScope && attrs.has('itemscope') &&
      !properties.includes('mainentityofpage');
    for (const child of [...node.childNodes].reverse()) stack.push({ node: child, scope, nestedEntity: childEntity });
  }
  const matchedByUrl = scopes.filter(scope => scope.urls.length && scope.urls.every(identity.matches));
  const rejectedScope = scopes.some(scope => scope.urls.length > 0 && !matchedByUrl.includes(scope));
  const anonymous = identity.unscoped && !rejectedScope ? scopes.filter(scope => !scope.urls.length) : [];
  const matchedByTitle = anonymous.filter(scope =>
    scope.fields.explicitHeadline.some(title => expectedTitles.includes(title)));
  const ranked = matchedByUrl.length ? matchedByUrl : matchedByTitle.length ? matchedByTitle : anonymous;
  const scope = ranked.length === 1 ? ranked[0] : null;
  if (!scope) return { rejectedScope, hasArticleScope: scopes.length > 0 };
  headings.push(...scope.headings);
  const explicitHeadline = uniqueValue(scope.fields.explicitHeadline);
  return {
    explicitHeadline,
    verifiedHeadline: matchedByUrl.includes(scope) || matchedByTitle.includes(scope) ? explicitHeadline : null,
    author: uniqueValue(scope.fields.author),
    ...publicationEvidence(scope.fields.publishedAt),
    structuredImages: scope.images, rejectedScope, declaredScope: matchedByUrl.includes(scope),
    hasArticleScope: true, imageScope: scope.root,
  };
}

const NON_PUBLIC_EVIDENCE_MARKER = regionMarkerPattern('abstract|excerpt|newsletter|social|share|comments?|modal');
// Also recognise the existing compound ID/class hints that prune the gate scan.
const PRUNED_HIDDEN_MARKER = regionMarkerPattern('sr-only|visually-hidden');
const NON_EVIDENCE_CONTROLS = new Set(['form', 'button', 'label', 'details']);
const softErrorHeadline = /^(?:404\b|(?:page |article )?not found\b|(?:this |the )?(?:page|article)\b.{0,64}\b(?:not found|no longer available)\b|access denied\b|just a moment\b|attention required\b)/i;

function pageMarker(element: MarkedElement): string {
  return articleRegionMarker(element.tagName, attribute(element, 'id'), attribute(element, 'class'));
}

function isPublicTraversalBoundary(element: MarkedElement): boolean {
  // Keep the native chrome and non-rendered boundaries of the existing gate scan.
  return isArticleChromeTag(element.tagName) || isNonRenderedMarkupTag(element.tagName) ||
    element.tagName === 'noscript' || isHiddenArticleElement(name => attribute(element, name));
}

function hasNonPublicEvidenceMarker(marker: string): boolean {
  return hasUnrelatedMetadataMarker(marker) || hasConsentUiMarker(marker) || NON_PUBLIC_EVIDENCE_MARKER.test(marker);
}

function excludedPublicText(element: MarkedElement): boolean {
  if (isPublicTraversalBoundary(element) || NON_EVIDENCE_CONTROLS.has(element.tagName)) return true;
  const marker = pageMarker(element);
  return PRUNED_HIDDEN_MARKER.test(marker) || hasNonPublicEvidenceMarker(marker) ||
    hasVisuallyHiddenClass(attribute(element, 'class')) ||
    isArticleChrome(element.tagName, attribute(element, 'role'), marker);
}

function publicArticleEvidence(document: DefaultTreeAdapterTypes.Document, marked: NativeMetadata,
  head: ArticleHeadMetadata, identity: ResponseIdentity, requireClosedScope: boolean, prefixLength: number,
  labourHomeHeadline?: string) {
  if (!identity.unscoped || marked.rejectedScope || !(identity.declared || identity.structured || marked.declaredScope) ||
      head.privateContent) return null;
  const landmarks: MarkedElement[] = [];
  const page: Array<{ element: MarkedElement; excludedAncestor: boolean;
    gateSearch: 'standard' | 'visually-hidden' | 'explicit-only' }> = document.childNodes
    .filter((node): node is MarkedElement => 'tagName' in node)
    .map(element => ({ element, excludedAncestor: false, gateSearch: 'standard' }));
  let visibleArticleScope = false;
  let body: MarkedElement | undefined;
  while (page.length) {
    const { element, excludedAncestor, gateSearch } = page.pop()!;
    if (isPublicTraversalBoundary(element)) continue;
    const marker = pageMarker(element);
    const prunedHiddenMarker = PRUNED_HIDDEN_MARKER.test(marker);
    const visuallyHidden = hasVisuallyHiddenClass(attribute(element, 'class'));
    const explicitGatesOnly = gateSearch === 'explicit-only';
    if (explicitGatesOnly && (prunedHiddenMarker || visuallyHidden)) continue;
    if (articleAccessGate.test(marker) || !explicitGatesOnly && element.tagName === 'input' &&
        attribute(element, 'type')?.toLowerCase() === 'password') return null;
    if (prunedHiddenMarker) continue;
    const excludedByMarker = hasNonPublicEvidenceMarker(marker);
    // Preserve gate checks already reached through visually hidden utility markup.
    // Newly traversed branches are limited to explicit markers in visible regions.
    if (excludedByMarker && (visuallyHidden || gateSearch === 'visually-hidden')) continue;
    const excluded = excludedAncestor || excludedByMarker || visuallyHidden ||
      isArticleChrome(element.tagName, attribute(element, 'role'), marker);
    if (!excluded) {
      if (element === marked.imageScope) visibleArticleScope = true;
      if (element.tagName === 'body') body = element;
      if (isMainLandmark(element.tagName, attribute(element, 'role'))) landmarks.push(element);
    }
    // In previously skipped branches inspect explicit markers, without extending
    // the standalone password-input check to unrelated page UI.
    const childGateSearch = excludedByMarker ? 'explicit-only' : visuallyHidden ? 'visually-hidden' : gateSearch;
    for (const child of elementChildren(element)) {
      page.push({ element: child, excludedAncestor: excluded, gateSearch: childGateSearch });
    }
  }
  const scope = visibleArticleScope ? marked.imageScope : !marked.hasArticleScope && landmarks.length === 1
    ? landmarks[0] : !marked.hasArticleScope && !landmarks.length && labourHomeHeadline ? body : undefined;
  if (!scope || requireClosedScope && !scope.sourceCodeLocation?.endTag) return null;
  const titles = [head.verifiedHeadline, head.ogTitle, head.twitterTitle, head.htmlTitle,
    marked.declaredScope ? marked.explicitHeadline : null];
  const scoped = Boolean(marked.imageScope);
  const articleMetadata = Boolean(identity.structured || head.publishedAt || marked.publishedAt || head.articleType ||
    labourHomeHeadline);
  const headings: MarkedElement[] = [];
  let hasContent = false;
  const elements = [{ element: scope, allowParagraph: true, explicitBody: false }];
  while (elements.length) {
    const { element, allowParagraph, explicitBody } = elements.pop()!;
    if (excludedPublicText(element) ||
        element !== scope && scope.tagName === 'article' && element.tagName === 'article') continue;
    if (element.tagName === 'h1') headings.push(element);
    const inBody = explicitBody || articleBodyProperty.test(attribute(element, 'itemprop') ?? '') ||
      (attribute(element, 'class') ?? '').split(/\s+/).includes('entry-content');
    const inContent = allowParagraph && (element.tagName !== 'header' || inBody);
    const paragraph = element.sourceCodeLocation;
    if (headings.length === 1 && inContent && (scoped || inBody || articleMetadata) &&
        element.tagName === 'p' && paragraph && (paragraph.endTag || paragraph.endOffset < prefixLength)) {
      // Count meaningful visible text without copying or retaining paragraph content.
      let letters = 0;
      const parts = [...element.childNodes];
      while (parts.length && letters < 40) {
        const part = parts.pop()!;
        if (part.nodeName === '#text' && 'value' in part) {
          for (const character of part.value) {
            if (/\p{L}/u.test(character) && ++letters >= 40) break;
          }
        } else if ('tagName' in part && !excludedPublicText(part)) {
          parts.push(...part.childNodes);
        }
      }
      hasContent ||= letters >= 40;
    }
    for (const child of elementChildren(element).reverse()) {
      elements.push({ element: child, allowParagraph: inContent, explicitBody: inBody });
    }
  }
  const heading = headings.length === 1 ? headings[0] : undefined;
  // Filtering positive evidence must preserve the existing protected-headline check.
  if (!hasContent || !heading || protectedHeadline(text(markedText(heading)))) return null;
  const headline = text(markedText(heading, false, excludedPublicText));
  // Only current, identity-linked publisher evidence can corroborate this heading.
  return headline && !protectedHeadline(headline) && (labourHomeHeadline ? headline === labourHomeHeadline
    : titles.some(title => title && (title === headline || normalisePublisherHeadline(title, head.publisher, headline) === headline)))
    ? { headline, scope } : null;
}

function markedText(element: MarkedElement, preferMarkedName = false,
  excludeChild?: (element: MarkedElement) => boolean): string {
  // Collect text only inside selected metadata elements. An author microdata
  // object may include affiliations and links, so prefer its explicit name.
  const stack = element.childNodes.map(node => ({ node, name: !preferMarkedName })).reverse();
  let value = '';
  while (stack.length > 0 && value.length < 1000) {
    const { node, name } = stack.pop()!;
    if (name && node.nodeName === '#text' && 'value' in node) value += node.value;
    else if ('tagName' in node && !isNonRenderedMarkupTag(node.tagName) && !excludeChild?.(node)) {
      const nameField = node.attrs.some(attr =>
        attr.name === 'itemprop' && attr.value.toLowerCase().split(/\s+/).includes('name'));
      const content = nameField ? node.attrs.find(attr => attr.name === 'content')?.value : undefined;
      if (content) value += content;
      else stack.push(...node.childNodes.map(child => ({ node: child, name: name || nameField })).reverse());
    }
  }
  return value;
}

const PUBLICATION_LABEL = /^(?:published on|publication date|date published|published)\s*(?::\s*|\s+|$)/i;
const EXACT_PUBLICATION_LABEL = /^(?:published on|publication date|date published|published)\s*:?$/i;
const HEADER_CONTAINER = /(?:^|[\s_-])(?:article|post|news|press[-_]release|blog)[-_ ](?:header|hero|heading|title)(?:$|[\s_-])/i;
const HEADER_TEXT_TAGS = new Set(['div', 'span', 'p', 'time', 'small', 'strong', 'b', 'em']);
const HEADER_SPACING_CLASS = /(?:^|[\s_-])(?:spacer|spacing|space|gap)(?:$|[\s_-])/i;
const MAX_HEADER_FIELD_LENGTH = 600;
const MAX_HEADER_DATE_FIELDS = 3;
const MAX_HEADER_SPACERS = 2;

function attribute(element: MarkedElement, name: string): string | undefined {
  return element.attrs.find(attr => attr.name === name)?.value;
}

function elementChildren(parent: MarkedElement): MarkedElement[] {
  return parent.childNodes.filter((node): node is MarkedElement => 'tagName' in node);
}

function emptyHeaderSpacer(element: MarkedElement): boolean {
  const location = element.sourceCodeLocation;
  const classes = attribute(element, 'class') ?? '';
  return (element.tagName === 'div' || element.tagName === 'span') &&
    Boolean(location?.endTag && location.endOffset - location.startOffset <= MAX_HEADER_FIELD_LENGTH) &&
    HEADER_SPACING_CLASS.test(classes) && !hasUnrelatedMetadataMarker(classes) && !/(?:^|\s)w-dyn-/i.test(classes) &&
    element.attrs.every(({ name, value }) => name === 'class' ||
      name === 'aria-hidden' && value === 'true' || name === 'role' && ['none', 'presentation'].includes(value)) &&
    element.childNodes.every(node => node.nodeName === '#comment' ||
      node.nodeName === '#text' && 'value' in node && node.value.trim() === '');
}

function followingHeaderFields(parent: MarkedElement, heading: MarkedElement): MarkedElement[] {
  const fields: MarkedElement[] = [];
  let spacers = 0;
  // Allow one extra field for a standalone label's adjoining value.
  for (let index = parent.childNodes.indexOf(heading) + 1; fields.length <= MAX_HEADER_DATE_FIELDS; index++) {
    const node = parent.childNodes[index];
    if (!node) break;
    if (!('tagName' in node)) {
      if (node.nodeName === '#text' && 'value' in node && node.value.trim()) break;
      continue;
    }
    if (!emptyHeaderSpacer(node)) fields.push(node);
    else if (++spacers > MAX_HEADER_SPACERS) break;
  }
  return fields;
}

function webflowMarkers(htmlHead: string): boolean {
  const html = /<html\b[^>]*>/i.exec(htmlHead)?.[0];
  if (html) {
    const attrs = metaAttributes(html);
    if (attrs.get('data-wf-page') && attrs.get('data-wf-site')) return true;
  }
  return (htmlHead.match(/<meta\b[^>]*>/gi) ?? []).some(tag => {
    const attrs = metaAttributes(tag);
    return attrs.get('name')?.toLowerCase() === 'generator' && /^webflow$/i.test(attrs.get('content') ?? '');
  });
}

// Restrict text inspection to short, explicitly closed header fields. Larger
// containers, rich text, links, and embedded or hidden components cannot be dates.
function headerFieldText(element: MarkedElement): string | null {
  const location = element.sourceCodeLocation;
  if (!location?.endTag || location.endOffset - location.startOffset > MAX_HEADER_FIELD_LENGTH ||
      !HEADER_TEXT_TAGS.has(element.tagName) ||
      hasHiddenArticleAttribute(attribute(element, 'hidden'), attribute(element, 'aria-hidden')) ||
      hasUnrelatedMetadataMarker(attribute(element, 'class') ?? '') ||
      elementChildren(element).some(child => headerFieldText(child) === null)) return null;
  return normaliseMetadataText(markedText(element));
}

function headerDateValue(element: MarkedElement): string | null {
  const visible = headerFieldText(element);
  if (visible === null) return null;
  const datetime = element.tagName === 'time' ? attribute(element, 'datetime') ?? null : null;
  return publisherPublicationDate(datetime) ? datetime : visible;
}

function labelledHeaderDate(element: MarkedElement, next: MarkedElement | undefined):
  { value: string; consumesNext: boolean } | null {
  const content = headerFieldText(element);
  if (content === null) return null;
  const fields = elementChildren(element);
  const [labelField, dateField] = fields;
  if (fields.length === 2 && labelField && dateField &&
      EXACT_PUBLICATION_LABEL.test(headerFieldText(labelField) ?? '')) {
    return { value: headerDateValue(dateField) ?? '', consumesNext: false };
  }
  const time = fields.length === 1 && labelField?.tagName === 'time' ? labelField : null;
  const directText = time ? element.childNodes.flatMap(node => 'value' in node ? [node.value] : []).join(' ') : '';
  if (time && EXACT_PUBLICATION_LABEL.test(normaliseMetadataText(directText))) {
    return { value: headerDateValue(time) ?? '', consumesNext: false };
  }
  const label = PUBLICATION_LABEL.exec(content);
  if (!label) return null;
  const inline = content.slice(label[0].length);
  if (inline) return publisherPublicationDate(inline) ? { value: inline, consumesNext: false } : null;
  if (!next) return null;
  const nextText = headerDateValue(next);
  if (nextText === null) return null;
  return { value: nextText, consumesNext: true };
}

function webflowArticleHeader(document: DefaultTreeAdapterTypes.Document, heading: MarkedElement | undefined,
  url: string, head: ArticleHeadMetadata, identity: ResponseIdentity): NativeMetadata {
  if (!heading?.sourceCodeLocation?.endTag || !identity.unscoped) return {};
  const html = document.childNodes.find((node): node is MarkedElement => 'tagName' in node && node.tagName === 'html');
  const pageHead = html && elementChildren(html).find(node => node.tagName === 'head');
  const declarations = pageHead ? elementChildren(pageHead) : [];
  const markers = html && attribute(html, 'data-wf-page') && attribute(html, 'data-wf-site');
  const generator = declarations.some(node => node.tagName === 'meta' &&
    attribute(node, 'name')?.toLowerCase() === 'generator' && /^webflow$/i.test(attribute(node, 'content') ?? ''));
  if (!markers && !generator) return {};
  const articleType = declarations.some(node => node.tagName === 'meta' &&
    attribute(node, 'property')?.toLowerCase() === 'og:type' &&
    attribute(node, 'content')?.toLowerCase().trim() === 'article');
  const page = new URL(url);
  // The contract verifies this collection permalink even when OG type is missing.
  const knownPermalink = ['uk100.org', 'www.uk100.org'].includes(page.hostname) &&
    /^\/press-releases\/[a-z0-9]+(?:-[a-z0-9]+)*\/?$/.test(page.pathname);

  let headerContext = false;
  let current = heading;
  const labelledDates: string[] = [];
  for (let depth = 0; depth < 4; depth++) {
    const parent = current.parentNode;
    if (!parent || !('tagName' in parent) || parent.tagName === 'body' && current !== heading) break;
    const classes = attribute(parent, 'class') ?? '';
    if (/(?:^|\s)w-dyn-item(?:\s|$)/i.test(classes)) return {};
    headerContext ||= parent.tagName === 'header' || HEADER_CONTAINER.test(classes);
    const position = elementChildren(parent).indexOf(current);
    // Only contiguous metadata beside the heading or its leading wrapper belongs to this header.
    if (position === 0 || current === heading) {
      const fields = followingHeaderFields(parent, current);
      for (let index = 0; index < MAX_HEADER_DATE_FIELDS && fields[index]; index++) {
        const date = labelledHeaderDate(fields[index]!, fields[index + 1]);
        if (!date) break;
        labelledDates.push(date.value);
        if (date.consumesNext) index++;
      }
    }
    if (position !== 0 && current !== heading) break;
    current = parent;
  }
  const publication = publicationEvidence(labelledDates);
  const publishedAt = publication.publishedAt;
  const primary = Boolean(headerContext || labelledDates.length);
  const article = articleType || head.verifiedHeadline || identity.declared && publishedAt ||
    knownPermalink && (identity.declared || labelledDates.length);
  if (!primary || !article) return {};
  const explicitHeadline = text(markedText(heading));
  return { explicitHeadline, verifiedHeadline: explicitHeadline, ...publication };
}

export type ArticleHeadMetadata = {
  imageMetadataAmbiguous?: boolean;
  imageHeadComplete?: boolean;
  platformTenants?: ImagePlatformTenants;
  ogImage: string | null;
  twitterImage: string | null;
  ogTitle: string | null;
  twitterTitle: string | null;
  htmlTitle: string | null;
  ogDescription: string | null;
  twitterDescription: string | null;
  htmlDescription: string | null;
  publisher: string | null;
  author: string | null;
  publishedAt: string | null;
  explicitHeadline?: string | null;
  verifiedHeadline?: string | null;
  publishedAtConflict?: boolean;
  publishedAtInvalid?: boolean;
  structuredImages?: string[];
  restriction?: PublisherRestriction;
  articleType?: boolean;
  privateContent?: boolean;
  publicArticle?: boolean;
  articleIdentityVerified?: boolean;
  accessIdentityVerified?: boolean;
  identityDiagnostic?: MetadataIdentityDiagnostic;
};

type HeadInspection = { metadata: ArticleHeadMetadata; identity: ResponseIdentity };

// Only actual document boundaries count. Inline scripts can contain literal
// HTML strings (including head/body tags); they are not page delimiters.
type DocumentBoundaries = { headEnd?: number; bodyStart?: number; bodyClosed?: boolean; headComplete?: boolean };

function documentBoundaries(html: string): DocumentBoundaries {
  if (!/<\/head\s*>|<body\b|<\/body\s*>/i.test(html)) return {};
  const document = parse(html, { sourceCodeLocationInfo: true });
  const root = document.childNodes.find((node): node is MarkedElement =>
    'tagName' in node && node.tagName === 'html');
  if (!root) return {};
  const children = elementChildren(root);
  const head = children.find(element => element.tagName === 'head')?.sourceCodeLocation;
  const body = children.find(element => element.tagName === 'body')?.sourceCodeLocation;
  const bodyStartTag = body?.startTag;
  const omittedHeadClose = bodyStartTag && (!head || head.endOffset === bodyStartTag.startOffset);
  return { headEnd: head?.endTag?.startOffset, bodyStart: body?.startOffset,
    bodyClosed: Boolean(body?.endTag), headComplete: Boolean(head?.endTag || omittedHeadClose) };
}

function headMetadataPrefix(html: string, boundaries = documentBoundaries(html)): string {
  const { headEnd, bodyStart } = boundaries;
  return html.slice(0, Math.min(headEnd ?? html.length, bodyStart ?? html.length));
}

function platformTenants(htmlHead: string, markup: string, source: ArticleIdentity['source'],
  identity: ResponseIdentity): ImagePlatformTenants | undefined {
  if (!identity.declared && !identity.structured) return undefined;
  const tenants: ImagePlatformTenants = {};
  const htmlTag = /^\s*(?:<!doctype[^>]*>\s*)?<html\b[^>]*>/i.exec(markup)?.[0];
  if (htmlTag && identity.canonical) {
    const site = metaAttributes(htmlTag).get('data-wf-site');
    if (site) tenants.webflow = imagePlatformSiteId(site) ?? null;
  }
  const declarations = htmlHead.replace(/<(style|template|noscript)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '');
  for (const script of declarations.matchAll(/(<script\b[^>]*>)([\s\S]*?)<\/script\s*>/gi)) {
    if (metaAttributes(script[1]!).get('data-name') !== 'static-context') continue;
    const assignment = /^\s*(?:Static\s*=\s*window\.Static\s*\|\|\s*\{\};\s*)?(?:window\.)?Static\.SQUARESPACE_CONTEXT\s*=\s*(\{[\s\S]*\})\s*;?\s*$/.exec(script[2]!);
    let verifiedId: string | undefined;
    if (assignment) {
      try {
        const website = jsonLdRecord(jsonLdRecord(JSON.parse(assignment[1]!))?.website);
        const domain = typeof website?.primaryDomain === 'string' &&
          website.primaryDomain.toLowerCase().replace(/^www\./, '');
        if (domain && publisherDomains(source).includes(domain)) verifiedId = imagePlatformSiteId(website?.id);
      } catch { /* Scripts are parsed as inert JSON only. */ }
    }
    tenants.squarespace = verifiedId &&
      (tenants.squarespace === undefined || tenants.squarespace === verifiedId) ? verifiedId : null;
  }
  return Object.keys(tenants).length ? tenants : undefined;
}

function inspectArticleHead(html: string, finalUrl?: string, article?: ArticleIdentity,
  markedConflict = false, collectPlatform = true, boundaries = documentBoundaries(html)): HeadInspection {
  const htmlHead = headMetadataPrefix(html, boundaries).replace(/<!--(?:[\s\S]*?-->|[\s\S]*$)/g, '');
  const markup = htmlHead.replace(/<(script|style|template|noscript)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '');
  const metadata = new Map<string, string | null>();
  const ogUrls: unknown[] = [];
  const twitterUrls: unknown[] = [];
  const canonicalLinks: unknown[] = [];
  for (const tag of markup.match(/<(?:meta|link)\b[^>]*>/gi) ?? []) {
    const attributes = metaAttributes(tag);
    if (/^<link/i.test(tag)) {
      if (attributes.get('rel')?.toLowerCase().split(/\s+/).includes('canonical')) {
        canonicalLinks.push(attributes.get('href'));
      }
      continue;
    }
    const itemProperty = attributes.get('itemprop')?.toLowerCase();
    const name = (attributes.get('property') ?? attributes.get('name'))?.toLowerCase() ??
      (itemProperty === 'datepublished' ? itemProperty : undefined);
    const content = attributes.get('content');
    if (name === 'og:url') ogUrls.push(content);
    if (name === 'twitter:url') twitterUrls.push(content);
    if (name && content) {
      const previous = metadata.get(name);
      if (previous === undefined) metadata.set(name, content);
      else if (previous !== content) metadata.set(name, null);
    }
  }
  const rawText = (name: string): string | null => {
    const value = metadata.get(name);
    return value ? normaliseMetadataText(value) || null : null;
  };
  const records = structuredArticleRecords(htmlHead.replace(
    /<(style|template|noscript)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ''));
  const identity = assessResponseIdentity(finalUrl, article, canonicalLinks, ogUrls, twitterUrls, records, markedConflict);
  const usable = (name: string) => name.startsWith('twitter:') ? identity.twitter
    : /^(?:og:|article:)/.test(name) ? identity.social : identity.standard;
  const title = (name: string) => usable(name) ? rawText(name) : null;
  const rawHtmlTitle = text(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(markup)?.[1]);
  const htmlTitle = identity.standard ? rawHtmlTitle : null;
  const structured = structuredArticleMetadata(records, finalUrl, title('og:title') ?? htmlTitle, identity);
  const byline = [structured.author, title('author'), title('article:author'),
    title('og:article:author'), title('dc.creator'), title('dcterms.creator')]
    .find(value => value && !/^(?:https?:|mailto:|\/\/)/i.test(value));
  const dateProperties = ['article:published_time', 'og:article:published_time',
    'dcterms.issued', 'dc.date.issued', 'dc.date.published', 'datepublished'];
  const standardPublication = dateProperties.some(name => usable(name) && metadata.has(name) && metadata.get(name) === null)
    ? { publishedAtConflict: true } : publicationEvidence(dateProperties.map(title));
  const publication = structured.publishedAtConflict || standardPublication.publishedAtConflict
    ? { publishedAtConflict: true }
    : publicationEvidence([structured.publishedAt, standardPublication.publishedAt]);
  const passwordRequired = metadata.get('article:access_status')?.toLowerCase() === 'password_required';
  const restriction = passwordRequired ? 3 : [structured.explicitHeadline,
    rawText('og:title'), rawText('twitter:title'), rawHtmlTitle].some(protectedHeadline) ? 2 : undefined;
  const result: ArticleHeadMetadata = {
    imageHeadComplete: Boolean(boundaries.headComplete),
    ...(restriction ? { restriction } : {}),
    ...(structured.explicitHeadline ? { explicitHeadline: structured.explicitHeadline } : {}),
    ...(structured.verifiedHeadline ? { verifiedHeadline: structured.verifiedHeadline } : {}),
    ...(structured.structuredImages?.length ? { structuredImages: structured.structuredImages } : {}),
    ...(publication.publishedAtConflict ? { publishedAtConflict: true } : {}),
    ...(!publication.publishedAt && (structured.publishedAtInvalid || standardPublication.publishedAtInvalid)
      ? { publishedAtInvalid: true } : {}),
    ...(collectPlatform && article && identity.unscoped ? { platformTenants: platformTenants(htmlHead, markup, article.source, identity) } : {}),
    ...(identity.diagnostic ? { identityDiagnostic: identity.diagnostic } : {}),
    ...(identity.unscoped && (identity.declared || identity.structured)
      ? { articleIdentityVerified: true } : {}),
    ...(title('og:type')?.toLowerCase() === 'article' ? { articleType: true } : {}),
    ...(structured.privateContent ? { privateContent: true } : {}),
    ogImage: identity.social ? metadata.get('og:image') ?? metadata.get('og:image:secure_url') ?? null : null,
    twitterImage: identity.twitter ? metadata.get('twitter:image') ?? null : null,
    ogTitle: title('og:title'),
    twitterTitle: title('twitter:title'),
    htmlTitle,
    ogDescription: title('og:description'),
    twitterDescription: title('twitter:description'),
    htmlDescription: title('description'),
    publisher: title('og:site_name') ?? structured.publisher ?? null,
    author: byline ?? null,
    publishedAt: publication.publishedAt ?? null,
  };
  // Exact asset evidence comes only from the verified first-party document head.
  // Conflicting primary declarations cannot establish an asset association.
  const primaryKeys = ['og:image', 'og:image:secure_url', 'twitter:image'];
  const primary = primaryKeys.filter(key => metadata.has(key));
  const candidates = primary.map(key => metadata.get(key));
  const exactStructured = identity.structured ? structured.structuredImages ?? [] : [];
  const imageValues = [...candidates, ...exactStructured];
  const distinct = new Set(imageValues.filter((value): value is string => Boolean(value))
    .map(value => decodeHtmlEntities(value).trim()));
  const ambiguous = candidates.some(value => value === null) || distinct.size > 1;
  if (ambiguous || primary.length > 0 && !identity.unscoped) result.imageMetadataAmbiguous = true;
  const selected = distinct.size === 1 ? [...distinct][0] : undefined;
  if (boundaries.headComplete && collectPlatform && article && identity.unscoped && identity.declared &&
      !restriction && !structured.privateContent && !ambiguous && selected && isSharedPlatformImageUrl(selected) &&
      (primary.length > 0 || exactStructured.length > 0)) {
    const tenants = result.platformTenants;
    // A differing site identifier needs corroboration by independent image declarations.
    const inspected = inspectPreviewImageUrl(selected, article.source, finalUrl, tenants);
    const corroborated = primary.includes('twitter:image') && primary.some(key => key.startsWith('og:')) ||
      primary.length > 0 && exactStructured.length > 0;
    if (inspected.reason === 'preview_image_tenant_missing' ||
        inspected.reason === 'preview_image_tenant_conflict' && corroborated) {
      result.platformTenants = { ...tenants, exactArticleImage: {
        article: article.canonicalUrl, image: selected,
        publisher: article.source.canonical_domain.toLowerCase().replace(/^www\./, ''),
      } };
    }
  }
  return { metadata: result, identity };
}

export function extractArticleHeadMetadata(htmlHead: string, requestUrl?: string,
  identity?: ArticleIdentity): ArticleHeadMetadata {
  return inspectArticleHead(htmlHead, requestUrl, identity).metadata;
}

export function normalisePublisherHeadline(title: string, publisher: string | null,
  explicitHeadline?: string | null): string {
  const headline = normaliseMetadataText(title);
  if (!publisher || explicitHeadline === headline || !headline.endsWith(publisher)) return headline;
  const prefix = headline.slice(0, -publisher.length);
  const separator = /(?: +[-–—] +| *\| *|: +)$/.exec(prefix);
  if (!separator) return headline;
  const remaining = prefix.slice(0, separator.index).trimEnd();
  return remaining && !/[|:–—]$/.test(remaining) ? remaining : headline;
}

function compactPublisherTitle(originalTitle: string,
  candidates: Array<string | null>): string | null {
  const original = normaliseMetadataText(originalTitle);
  const comparableOriginal = original.toLocaleLowerCase('en-GB');
  for (const candidateValue of candidates) {
    if (!candidateValue) continue;
    const candidate = normaliseMetadataText(candidateValue);
    if (candidate.length < 5 || candidate.length >= original.length ||
        candidate.toLocaleLowerCase('en-GB') === comparableOriginal) continue;
    return candidate;
  }
  return null;
}

function hasSufficientEarlyMetadata(metadata: ArticleHeadMetadata): boolean {
  return Boolean(
    (metadata.ogImage || metadata.twitterImage) &&
    metadata.publishedAt &&
    (metadata.ogTitle || metadata.twitterTitle || metadata.htmlTitle),
  );
}

export function extractPublisherArticleMetadata(html: string, url: string,
  expectedTitle?: string, head?: ArticleHeadMetadata, identity?: ArticleIdentity): ArticleHeadMetadata {
  const inspection = inspectArticleHead(html, url, identity);
  return extractMarkedPublisherMetadata(html, url, { ...inspection, metadata: head ?? inspection.metadata },
    identity, expectedTitle).metadata;
}

function extractMarkedPublisherMetadata(html: string, url: string, inspection: HeadInspection,
  article?: ArticleIdentity, expectedTitle?: string, verifyAccess = false, requireClosedScope = false,
  labourHomePreferred = false, requireClosedDocument = false, collectPlatform = true) {
  const { metadata, identity } = inspection;
  const titles = [metadata.explicitHeadline, metadata.ogTitle, metadata.htmlTitle, expectedTitle]
    .filter((title): title is string => Boolean(title));
  const webflow = webflowMarkers(headMetadataPrefix(html));
  const document = parse(html, { sourceCodeLocationInfo: webflow || verifyAccess });
  const headings: MarkedElement[] = [];
  const marked = markedArticleMetadata(document, titles, headings, identity);
  const head = identity.unscoped && marked.rejectedScope
    ? inspectArticleHead(html, url, article, true, collectPlatform).metadata : metadata;
  const unscoped = identity.unscoped && !marked.rejectedScope;
  const visible = webflow && unscoped && headings.length === 1
    ? webflowArticleHeader(document, headings[0], url, head, identity) : {};
  const visibleHeadline = headings.length === 1 ? text(markedText(headings[0]!)) : null;
  const restriction = passwordFormMarker(html) ? 3 : head.restriction ||
    ([visibleHeadline, marked.explicitHeadline].some(protectedHeadline) ? 2 : undefined);
  // A Labour Home page can corroborate its H1 outside a semantic article landmark
  // when both head declarations and the publisher's tenant image identify the article.
  const tenantImage = labourHomePreferred && article && identity.canonical && identity.openGraph &&
    previewImageFromPublisherMetadata(head, url, article.source);
  const labourHomeHeadline = tenantImage && isPublisherTenantImageCdnUrl(tenantImage) ? head.ogTitle ?? undefined : undefined;
  const documentElement = requireClosedDocument ? document.childNodes.find((node): node is MarkedElement =>
    'tagName' in node && node.tagName === 'html') : undefined;
  const closedDocument = documentElement?.sourceCodeLocation?.endTag && elementChildren(documentElement).some(element =>
    element.tagName === 'body' && element.sourceCodeLocation?.endTag);
  const publicEvidence = verifyAccess && !restriction && (!requireClosedDocument || closedDocument)
    ? publicArticleEvidence(document, marked, head, identity, requireClosedScope, html.length, labourHomeHeadline) : null;
  const scoped = publicEvidence && !marked.hasArticleScope
    ? markedArticleMetadata(document, titles, [], identity, publicEvidence.scope) : marked;
  const verifiedHeadline = publicEvidence?.headline ?? visible.verifiedHeadline ?? marked.verifiedHeadline ??
    (unscoped && identity.canonical && visibleHeadline && titles.includes(visibleHeadline)
      ? visibleHeadline : head.verifiedHeadline);
  const observedDate = publicationEvidence([head.publishedAt, scoped.publishedAt, visible.publishedAt]);
  const dateConflict = head.publishedAtConflict || scoped.publishedAtConflict || visible.publishedAtConflict ||
    observedDate.publishedAtConflict;
  return { unscopedImages: unscoped, imageScope: publicEvidence?.scope ?? marked.imageScope,
    hasArticleScope: marked.hasArticleScope, metadata: {
    ...head,
    explicitHeadline: publicEvidence?.headline ?? visible.explicitHeadline ?? marked.explicitHeadline ?? head.explicitHeadline,
    verifiedHeadline, restriction, publicArticle: Boolean(publicEvidence),
    articleIdentityVerified: Boolean(head.articleIdentityVerified || unscoped && marked.declaredScope),
    ...(marked.rejectedScope ? { identityDiagnostic: 'metadata_identity_conflict' } : {}),
    ...(verifyAccess ? {
      accessIdentityVerified: unscoped && Boolean(identity.declared || identity.structured || marked.declaredScope),
    } : {}),
    author: head.author ?? scoped.author ?? null,
    ...(dateConflict ? { publishedAtConflict: true } : {}),
    publishedAt: dateConflict ? null : observedDate.publishedAt === visible.publishedAt
      ? publisherPublicationDate(observedDate.publishedAt ?? null) : observedDate.publishedAt ?? null,
    publishedAtInvalid: head.publishedAtInvalid || scoped.publishedAtInvalid || visible.publishedAtInvalid,
    structuredImages: [...(head.structuredImages ?? []), ...(scoped.structuredImages ?? [])],
  } satisfies ArticleHeadMetadata };
}

type VisibleOptions = { enabled: true; needAuthor: boolean; needDate: boolean;
  needImage: boolean; needHeadline: boolean; expectedTitle?: string; verifyAccess?: boolean;
  allowLocalCopyMetadata?: boolean; revalidate?: boolean };

function publisherPreviewSelection(metadata: ArticleHeadMetadata, url: string,
  source: Pick<Source, 'source_key' | 'canonical_domain'>, allowExactAsset = true) {
  if (isSubstackPublisherDomain(source) && (!isPublicSubstackArticleUrl(url, source) ||
      !metadata.articleIdentityVerified)) {
    return { url: null, reason: 'invalid_preview_image_host', rejectedHost: 'substackcdn.com' };
  }
  // Preserve ordinary publisher/tenant candidate ordering. Differing presentation
  // variants only affect exceptional exact-asset corroboration.
  const { exactArticleImage, ...ordinaryTenants } = metadata.platformTenants ?? {};
  let reason: string | null = null;
  let rejectedHost: string | null = null;
  let tenantFailure: { reason: string; rejectedHost: string | null } | undefined;
  const candidates = [metadata.ogImage, metadata.twitterImage, ...(metadata.structuredImages ?? [])];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const candidateUrl = decodeHtmlEntities(candidate).trim();
    if (isSharedPlatformImageUrl(candidateUrl) && metadata.identityDiagnostic &&
        metadata.identityDiagnostic !== 'metadata_identity_slash_verified') {
      return { url: null, reason: 'preview_image_metadata_ambiguous', rejectedHost: new URL(candidateUrl).hostname };
    }
    const checked = inspectPreviewImageUrl(candidateUrl, source, url, ordinaryTenants);
    if (checked.url) return { url: checked.url, reason: null, rejectedHost: null };
    if (!tenantFailure && (checked.reason === 'preview_image_tenant_missing' ||
        checked.reason === 'preview_image_tenant_conflict')) {
      tenantFailure = { reason: checked.reason, rejectedHost: checked.rejectedHost ?? null };
    }
    if (!reason) {
      reason = checked.reason ?? null;
      rejectedHost = checked.rejectedHost ?? null;
    }
  }

  // The exceptional path is available only for a complete, identity-verified head
  // and the exact asset for which corroboration was established.
  if (allowExactAsset && tenantFailure && metadata.imageHeadComplete && !metadata.imageMetadataAmbiguous &&
      exactArticleImage && metadata.articleIdentityVerified &&
      candidates.some(candidate => candidate && decodeHtmlEntities(candidate).trim() === exactArticleImage.image)) {
    const exactIdentity = articleUrlEvidence(url, url, new URL(exactArticleImage.article), source);
    if (exactIdentity === 'exact' ||
        exactIdentity === 'slash' && metadata.identityDiagnostic === 'metadata_identity_slash_verified') {
      const checked = inspectPreviewImageUrl(exactArticleImage.image,
        { ...source, canonical_url: exactArticleImage.article }, url, metadata.platformTenants);
      if (checked.url) return { url: checked.url, reason: null, rejectedHost: null };
    }
  }
  if (allowExactAsset && tenantFailure) {
    return { url: null, reason: !metadata.imageHeadComplete ? 'preview_image_exact_asset_head_incomplete'
      : metadata.imageMetadataAmbiguous ? 'preview_image_metadata_ambiguous' : tenantFailure.reason,
      rejectedHost: tenantFailure.rejectedHost };
  }
  return { url: null, reason: reason ?? (metadata.imageMetadataAmbiguous ? 'preview_image_metadata_ambiguous' : null),
    rejectedHost };
}

export function previewImageFromPublisherMetadata(metadata: ArticleHeadMetadata, url: string,
  source: Pick<Source, 'source_key' | 'canonical_domain'>): string | null {
  // URL-only source-specific consumers cannot validate and persist exceptional provenance.
  return publisherPreviewSelection(metadata, url, source, false).url;
}

function visiblePublisherImage(html: string, url: string, source: Pick<Source,
  'source_key' | 'canonical_domain' | 'image_policy'>,
  inspected: Pick<ReturnType<typeof extractMarkedPublisherMetadata>, 'imageScope' | 'hasArticleScope' | 'unscopedImages'> & { metadata: ArticleHeadMetadata }) {
  const { exactArticleImage: _exceptional, ...ordinaryTenants } = inspected.metadata.platformTenants ?? {};
  const previewSource = { ...source, platformTenants: ordinaryTenants };
  if (isSubstackPublisherDomain(source) && (!isPublicSubstackArticleUrl(url, source) ||
      !inspected.metadata.articleIdentityVerified)) return null;
  if (!inspected.unscopedImages) return null;
  if (inspected.imageScope) {
    // Serializing the scope drops its ancestors. Apply their exclusions first.
    for (let parent = inspected.imageScope.parentNode; parent && 'tagName' in parent; parent = parent.parentNode) {
      const element = parent;
      if (excludedVisibleImageRegion(element.tagName, name => attribute(element, name))) return null;
    }
    return extractArticleVisiblePreviewImage(`<article>${serializeOuter(inspected.imageScope)}</article>`,
      url, previewSource, false, false);
  }
  return inspected.hasArticleScope ? null : extractArticleVisiblePreviewImage(html, url, previewSource, false, false);
}

async function readHtmlHead(response: Response, signal: AbortSignal, url: string,
  source: Pick<Source, 'source_key' | 'canonical_domain' | 'image_policy'>,
  identity: ArticleIdentity, options?: VisibleOptions, labourHomePreferred = false, cardTextOnly = false):
  Promise<{ metadata: ArticleHeadMetadata; visibleImage: string | null; partialFailure: boolean }> {
  if (!response.body) throw new ScanError('article_head_missing_body');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  let bytes = 0;
  let html = '';
  let head: HeadInspection | undefined;
  let webflow = false;
  let earlyPrefixAt = 32 * 1024;
  let checkedDocumentEnd = false;
  const accessProbeComplete = (bodyClosed?: boolean) => bytes >= 32 * 1024 || bodyClosed;
  const finish = (head: HeadInspection, prefix = '', partialFailure = false, requireClosedScope = partialFailure,
    requireClosedDocument = false) => {
    const inspected = prefix
      ? extractMarkedPublisherMetadata(prefix, url, head, identity, options?.expectedTitle,
        Boolean(options?.verifyAccess), requireClosedScope, labourHomePreferred,
        requireClosedDocument, !cardTextOnly)
      : { metadata: head.metadata, unscopedImages: head.identity.unscoped,
        imageScope: undefined, hasArticleScope: false };
    const { metadata, unscopedImages } = inspected;
    if (partialFailure) {
      // An interrupted metadata response cannot establish new exceptional authority,
      // even if the head was parsed before subsequent article access checks finished.
      metadata.imageHeadComplete = false;
      if (metadata.platformTenants?.exactArticleImage) {
        const { exactArticleImage: _discarded, ...ordinaryTenants } = metadata.platformTenants;
        metadata.platformTenants = ordinaryTenants;
      }
    }
    if (metadata.restriction) return { metadata, visibleImage: null, partialFailure };
    if (unscopedImages && prefix && source.source_key === 'families-for-clean-air' &&
        options?.needDate && options.expectedTitle && !metadata.publishedAt && !metadata.publishedAtConflict) {
      metadata.publishedAt = extractFamiliesForCleanAirPublishedDate(prefix, options.expectedTitle);
    }
    let visibleImage: string | null = null;
    if (unscopedImages && options?.needImage && prefix && !publisherPreviewSelection(metadata, url, source).url) {
      visibleImage = visiblePublisherImage(prefix, url, source, inspected);
      if (!visibleImage && source.source_key === 'dsawsp') {
        visibleImage = extractDsawspArticlePreviewImage(prefix, url, source, false);
      }
    }
    return { metadata, visibleImage, partialFailure };
  };
  const hasPartial = (metadata: ArticleHeadMetadata): boolean => Boolean(
    metadata.author || metadata.publishedAt || metadata.explicitHeadline || metadata.ogTitle ||
      metadata.twitterTitle || metadata.htmlTitle || metadata.publisher || metadata.restriction ||
      metadata.identityDiagnostic || publisherPreviewSelection(metadata, url, source).url);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        if (head) return finish(head, html);
        if (options || cardTextOnly) {
          const partial = inspectArticleHead(html, url, identity, false, !cardTextOnly);
          if (options ? hasPartial(partial.metadata) :
            partial.identity.unscoped && hasSufficientEarlyMetadata(partial.metadata)) return finish(partial);
        }
        throw new ScanError('article_head_incomplete');
      }
      const portion = value.subarray(0, MAX_HEAD_BYTES - bytes);
      bytes += portion.byteLength;
      html += decoder.decode(portion, { stream: true });
      const boundaries = !head || options && !options.verifyAccess ? documentBoundaries(html) : {};
      if (!head) {
        const { headEnd, bodyStart } = boundaries;
        const body = bodyStart !== undefined;
        const headOnly = body ? html.slice(0, bodyStart) : html;
        if (headEnd !== undefined && (bodyStart === undefined || headEnd < bodyStart)) {
          const htmlHead = html.slice(0, headEnd);
          head = inspectArticleHead(html, url, identity, false, !cardTextOnly, boundaries);
          const fields = head.metadata;
          webflow = Boolean(options && webflowMarkers(htmlHead));
          if (fields.restriction === 3 || !options || !options.verifyAccess && accessProbeComplete(boundaries.bodyClosed) &&
              (!options.needAuthor || fields.author) && (!options.needDate || fields.publishedAt) &&
              (!options.needHeadline || !webflow && fields.explicitHeadline) &&
              (!options.needImage || publisherPreviewSelection(fields, url, source).url)) return finish(head, html);
        } else if (!cardTextOnly || body) {
          // Card text can wait for a head boundary. Parsing each growing prefix
          // repeatedly reads the same markup, structured data and identity evidence.
          const partial = inspectArticleHead(html, url, identity, false, !cardTextOnly, boundaries);
          webflow = Boolean(options && webflowMarkers(headOnly));
          if (body && (webflow || options)) {
            // HTML may omit the explicit head end tag before opening the body.
            head = partial;
          } else if (!options && partial.identity.unscoped &&
              hasSufficientEarlyMetadata(partial.metadata)) return finish(partial);
          if (body && !head) {
            if (options && hasPartial(partial.metadata)) return finish(partial);
            throw new ScanError('article_head_incomplete');
          }
        }
      }
      if (head && labourHomePreferred && !checkedDocumentEnd && /<\/html\s*>\s*$/i.test(html)) {
        // Require real closing tags and the full access checks before stopping ahead of EOF.
        checkedDocumentEnd = true;
        const result = finish(head, html, false, true, true);
        if (result.metadata.publicArticle) return result;
      }
      if (head && options && !options.verifyAccess && (boundaries.bodyClosed ||
          !(webflow && options.needHeadline) && bytes >= earlyPrefixAt && bytes < MAX_HEAD_BYTES)) {
        earlyPrefixAt = bytes + 64 * 1024;
        const result = finish(head, html);
        if (result.metadata.restriction === 3 || boundaries.bodyClosed ||
            (!options.needAuthor || result.metadata.author) && (!options.needDate || result.metadata.publishedAt) &&
            (!options.needHeadline || result.metadata.explicitHeadline) &&
            (!options.needImage || result.visibleImage || publisherPreviewSelection(result.metadata, url, source).url)) return result;
      }
      if (bytes >= MAX_HEAD_BYTES) {
        if (head) return finish(head, html, false, true);
        const partial = inspectArticleHead(html, url, identity, false, !cardTextOnly);
        if (options && hasPartial(partial.metadata)) return finish(partial);
        if (cardTextOnly && partial.identity.unscoped && hasSufficientEarlyMetadata(partial.metadata)) {
          return finish(partial);
        }
        throw new ScanError('article_head_too_large');
      }
    }
  } catch (error) {
    if (options && !labourHomePreferred) {
      if (head) return finish(head, html, true);
      const partial = inspectArticleHead(html, url, identity, false, !cardTextOnly);
      if (hasPartial(partial.metadata)) return finish(partial, '', true);
    }
    if (error instanceof ScanError) throw error;
    if (signal.aborted) throw new ScanError('article_head_timeout');
    throw new ScanError('article_head_read_failed');
  } finally {
    try { await reader.cancel('Bounded metadata read complete'); } catch { /* best effort */ }
  }
}

export async function fetchArticleHeadMetadata(article: string | PublisherArticleMetadataTarget,
  source: Pick<Source, 'source_key' | 'canonical_domain' | 'image_policy' | 'content_fetch_policy'>,
  requireAllowedUrl?: (url: string) => Promise<void>, options?: VisibleOptions | { cardTextOnly: true }):
  Promise<ArticleHeadMetadata & { previewUrl: string | null; previewError: string | null;
    checkedAt: string; partialFailure: boolean; recovered: boolean; previewProvenance?: string | null;
    imageRequestHost?: string; imageRejectedHost?: string | null }> {
  const cardTextOnly = Boolean(options && 'cardTextOnly' in options);
  const visibleOptions = options && 'enabled' in options ? options : undefined;
  // The shared editorial/discovery resolver opts in. Legacy consumers retain
  // their own permissions, including the social-card description path.
  if ((source.image_policy !== 'remote_preview' &&
      !(source.image_policy === 'local_copy_permitted' && visibleOptions?.allowLocalCopyMetadata)) ||
      ['the-guardian', 'openaq', 'global-action-plan'].includes(source.source_key)) {
    throw new ScanError('article_head_not_permitted');
  }
  // AOL's source-specific restriction applies to presentation-head acquisition too.
  if (isAolPublisherDomain(source)) {
    throw new ScanError('article_head_not_permitted');
  }
  let target: PublisherArticleMetadataTarget;
  if (typeof article === 'string') {
    target = { canonical_url: article, original_url: article };
    if (publisherHttpsUrl(article, source)) {
      try { target.canonical_url = canonicalizeUrl(article, source); }
      catch { /* Preserve the legacy HTTPS target when the source cannot canonicalise it. */ }
    }
  } else {
    target = article;
  }
  if (isSubstackInboxUrl(target.canonical_url, source) ||
      isSubstackInboxUrl(target.original_url, source)) throw new ScanError('article_head_not_permitted');
  return fetchPublisherArticleMetadata(target, source, async (response, requestUrl, signal, route, requestedUrl,
    onReadComplete) => {
    const recovered = route === 'prohibited_redirect';
    const labourHomePreferred = route === 'labour_home_preferred_www';
    const identity = { canonicalUrl: target.canonical_url, requestedUrl, source };
    const defaultVisible = visibleOptions ?? (route ? {
      // Keep the existing prefix completion boundary for HTTPS redirect recovery.
      enabled: true, needImage: !cardTextOnly || recovered, needAuthor: false, needDate: false, needHeadline: false,
    } as const : undefined);
    const visible = labourHomePreferred && defaultVisible ? { ...defaultVisible, verifyAccess: true } : defaultVisible;
    const { metadata, visibleImage, partialFailure } = await readHtmlHead(response,
      signal, requestUrl, source, identity, visible, labourHomePreferred, cardTextOnly);
    onReadComplete?.();
    if (metadata.restriction || cardTextOnly) return { ...metadata, previewUrl: null,
      previewError: metadata.restriction ? 'publisher_restriction' : null,
      checkedAt: new Date().toISOString(), partialFailure, recovered,
      imageRequestHost: new URL(requestUrl).hostname, imageRejectedHost: null };
    const selected = publisherPreviewSelection(metadata, requestUrl, source);
    const rejectedArticleImage = selected.reason === 'preview_image_metadata_ambiguous' ||
      selected.reason === 'preview_image_exact_asset_head_incomplete' ||
      selected.reason?.startsWith('preview_image_tenant_');
    let preview = selected.url ?? visibleImage;
    let previewRejectedHost = selected.rejectedHost;
    let tenants = metadata.platformTenants;
    const identitySafe = !metadata.identityDiagnostic || metadata.identityDiagnostic === 'metadata_identity_slash_verified';
    if (!preview && !rejectedArticleImage && !options && !route && identitySafe) {
      try {
        preview = await fetchArticleVisiblePreviewImage(requestUrl, source, fetch, requireAllowedUrl,
          (html, finalUrl) => {
            const inspection = inspectArticleHead(html, finalUrl, identity);
            const candidate = extractMarkedPublisherMetadata(html, finalUrl, inspection, identity, undefined, false);
            if (candidate.metadata.restriction) return null;
            tenants = candidate.metadata.platformTenants;
            return publisherPreviewSelection(candidate.metadata, finalUrl, source).url ??
              visiblePublisherImage(html, finalUrl, source, candidate);
          });
      }
      catch { /* Legacy preview caller treats visible image as optional. */ }
    }
    if (!preview && !options && !route && identitySafe && source.source_key === 'dsawsp') {
      try {
        preview = await fetchDsawspArticlePreviewImage(requestUrl, source, async (input, init) => {
          if (requireAllowedUrl) await requireAllowedUrl(String(input));
          return fetch(input, init);
        });
      } catch { /* Publisher-specific visible image is optional. */ }
    }
    if (preview && requiresImageDomainCheck(preview) && requireAllowedUrl) {
      let blockedTarget = preview;
      try {
        for (const target of imageDomainCheckTargets(preview)) {
          blockedTarget = target;
          await requireAllowedUrl(target);
        }
      }
      catch (error) {
        if (!(error instanceof HttpError) || !error.message.startsWith('publisher_domain_blocked:')) throw error;
        return { ...metadata, previewUrl: null, previewError: 'preview_image_domain_blocked',
          checkedAt: new Date().toISOString(), partialFailure, recovered,
          imageRequestHost: new URL(requestUrl).hostname,
          imageRejectedHost: new URL(blockedTarget).hostname };
      }
    }
    const scopedSource = { ...source, canonical_url: target.canonical_url };
    const provenance = previewImageProvenance(preview, scopedSource, tenants);
    if (preview && exactArticleImageEvidenceMatches(preview, scopedSource, tenants?.exactArticleImage)) {
      // Do not persist asset-specific authority before bounded transport/content verification.
      if (!requireAllowedUrl) {
        return { ...metadata, previewUrl: null, previewError: 'preview_image_tenant_missing',
          checkedAt: new Date().toISOString(), partialFailure, recovered,
          imageRequestHost: new URL(requestUrl).hostname, imageRejectedHost: new URL(preview).hostname };
      }
      try {
        await readRemotePreviewImage(preview, { ...scopedSource, og_image_url: preview,
          image_platform_provenance: provenance }, requireAllowedUrl);
      } catch (error) {
        if (!(error instanceof RemotePreviewImageError)) throw error;
        return { ...metadata, previewUrl: null,
          previewError: error.upstreamStatus ? `image_upstream_http_${error.upstreamStatus}`
            : error.reasonCode ?? error.message,
          checkedAt: new Date().toISOString(),
          partialFailure: partialFailure || error.status === 504 || error.message === 'image_upstream_failed',
          recovered,
          imageRequestHost: error.requestHost ?? new URL(requestUrl).hostname,
          imageRejectedHost: error.rejectedHost ?? null };
      }
    }
    const previewError = preview ? null : selected.reason ?? (identitySafe ? 'preview_image_metadata_missing' : 'preview_image_metadata_ambiguous');
    return { ...metadata, previewUrl: preview, previewError,
      previewProvenance: provenance,
      checkedAt: new Date().toISOString(), partialFailure, recovered,
      imageRequestHost: new URL(requestUrl).hostname, imageRejectedHost: previewRejectedHost };
  }, { requireAllowedUrl, revalidate: visibleOptions?.revalidate,
    verifyLabourHomePreferred: metadata => ({
      identity_verified: Boolean(!metadata.identityDiagnostic && metadata.accessIdentityVerified),
      public_article_verified: Boolean(!metadata.restriction && !metadata.partialFailure && metadata.publicArticle &&
        metadata.verifiedHeadline && ![metadata.verifiedHeadline, metadata.htmlTitle, metadata.ogTitle]
          .some(title => title && softErrorHeadline.test(title))),
    }),
  });
}

export async function discoverArticleHeadPreviewMetadata(article: DiscoveredArticle,
  source: Source, requireAllowedUrl?: (url: string) => Promise<void>): Promise<Pick<DiscoveredArticle, 'preview_url' | 'display_title' |
    'display_title_origin' | 'preview_metadata_checked_at' | 'publisher_resolved_urls' |
    'author' | 'published_at' | 'image_platform_provenance'>> {
  const resolvedUrls: string[] = [];
  const metadata = await fetchArticleHeadMetadata(article, source, async url => {
    if (requireAllowedUrl) await requireAllowedUrl(url);
    resolvedUrls.push(url);
  });
  const displayTitle = compactPublisherTitle(article.title,
    [metadata.ogTitle, metadata.twitterTitle]);
  const previewUrl = metadata.previewUrl;
  return {
    preview_url: previewUrl,
    image_platform_provenance: metadata.previewProvenance,
    author: article.author ?? normaliseArticleAuthorForStorage(metadata.author, source.name),
    published_at: article.published_at ?? publisherPublicationDate(metadata.publishedAt),
    display_title: displayTitle,
    display_title_origin: displayTitle ? 'publisher' : null,
    preview_metadata_checked_at: metadata.checkedAt,
    publisher_resolved_urls: resolvedUrls,
  };
}
