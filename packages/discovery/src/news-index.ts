import {
  canonicalizeUrl, canonicalUrlHash, isPublicSubstackArticleUrl, isSubstackPublisherDomain,
  publisherHttpsUrl, remotePreviewUrl,
  type DiscoveredArticle, type Source,
} from '@uk-aq-media/core';
import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import { normaliseMetadataText } from './article-head-metadata';
import { fetchPublisherIndex } from './publisher-index-http';
import { publisherPublicationDate } from './publisher-publication-date';
import { ScanError } from './rss';

const NEWS_INDEXES = [
  {
    source_key: 'kings-college-london', name: "King's College London", domain: 'kcl.ac.uk',
    route_key: 'kings-college-london-news', url: 'https://www.kcl.ac.uk/news/search',
    path: /^\/news\/(?!search$|kings-news$|contactus$|spotlight$)[a-z0-9]+(?:[.-][a-z0-9]+)*$/,
    maxBytes: 1280 * 1024,
  },
  {
    source_key: 'uk100', name: 'UK100', domain: 'uk100.org',
    route_key: 'uk100-press-releases', url: 'https://www.uk100.org/latest-updates/press-releases',
    path: /^\/press-releases\/[a-z0-9]+(?:-[a-z0-9]+)*$/,
    maxBytes: 256 * 1024,
  },
] as const;

type NewsIndex = (typeof NEWS_INDEXES)[number];
export const NEWS_INDEX_SOURCE_KEYS: readonly string[] = NEWS_INDEXES.map(index => index.source_key);
const MAX_ITEMS = 20;

function exactPublisherHost(url: URL, index: NewsIndex): boolean {
  return url.hostname === index.domain || url.hostname === 'www.' + index.domain;
}

// Apply the dedicated source only to its verified permalink family. Other
// publisher sections and subdomains keep their existing attribution rules.
export function newsIndexSourceMatches(raw: string,
  source: Pick<Source, 'source_key' | 'canonical_domain'>): boolean {
  const index = NEWS_INDEXES.find(candidate => candidate.source_key === source.source_key);
  if (!index) return true;
  const allowed = publisherHttpsUrl(raw, source);
  if (!allowed || source.canonical_domain !== index.domain) return false;
  const url = new URL(allowed);
  return exactPublisherHost(url, index) && index.path.test(url.pathname);
}

export function configuredNewsIndexRoute(source: Source): string | null {
  const index = NEWS_INDEXES.find(candidate => candidate.source_key === source.source_key);
  const routes = source.discovery_config.routes;
  const route = routes?.[0];
  return index && source.enabled && source.name === index.name &&
    source.canonical_domain === index.domain && source.source_type === 'publisher' &&
    source.discovery_method === 'sitemap' && source.content_fetch_policy === 'discovery_metadata_only' &&
    source.ai_content_policy === 'disabled' && source.search_index_policy === 'metadata_only' &&
    source.discovery_config.retain_excerpt === false && routes?.length === 1 &&
    route?.route_key === index.route_key && route.url === index.url && route.max_items === MAX_ITEMS
    ? index.route_key : null;
}

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

function* descendants(root: Node): Generator<Node> {
  const stack: Node[] = 'childNodes' in root ? [...root.childNodes].reverse() : [];
  while (stack.length) {
    const node = stack.pop()!;
    yield node;
    if ('childNodes' in node) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]!);
    }
  }
}

function attr(element: Element, name: string): string | undefined {
  return element.attrs.find(attribute => attribute.name === name)?.value;
}

function hasClass(element: Element, name: string): boolean {
  return attr(element, 'class')?.split(/\s+/).includes(name) ?? false;
}

function firstElement(root: Node, matches: (element: Element) => boolean): Element | undefined {
  for (const node of descendants(root)) {
    if ('tagName' in node && matches(node)) return node;
  }
}

function fieldText(element?: Element): string {
  if (!element) return '';
  const parts: string[] = [];
  for (const node of descendants(element)) {
    if ('value' in node) parts.push(node.value);
  }
  return normaliseMetadataText(parts.join(''));
}

function kclCard(card: Element) {
  const heading = firstElement(card, element => element.tagName === 'h3');
  const link = heading && firstElement(heading, element => element.tagName === 'a');
  const date = firstElement(card, element => element.tagName === 'time');
  return {
    href: link && attr(link, 'href'), title: fieldText(link),
    date: date && (attr(date, 'datetime') || fieldText(date)),
    image: firstElement(card, element => element.tagName === 'img'),
  };
}

function uk100Card(card: Element) {
  const title = firstElement(card, element => attr(element, 'fs-list-field') === 'name');
  const date = firstElement(card, element => attr(element, 'fs-list-field') === 'date');
  return {
    href: attr(card, 'href'), title: fieldText(title), date: fieldText(date),
    image: firstElement(card, element => element.tagName === 'img' && hasClass(element, 'navbar10_blog-item-image')),
  };
}

function listingUrl(raw: string, index: NewsIndex, source: Source): string | null {
  const allowed = publisherHttpsUrl(raw, source);
  if (!allowed) return null;
  const url = new URL(allowed);
  return exactPublisherHost(url, index) && url.pathname === new URL(index.url).pathname &&
    !url.search && !url.hash ? url.href : null;
}

function listingImage(image: Element | undefined, url: string, source: Source, index: NewsIndex,
  articleUrl: string): string | null {
  const src = image && attr(image, 'src');
  if (!src || source.image_policy !== 'remote_preview') return null;
  if (isSubstackPublisherDomain(source) && !isPublicSubstackArticleUrl(articleUrl, source)) return null;
  try {
    const candidate = new URL(src, url);
    if (index.source_key === 'kings-college-london' && !exactPublisherHost(candidate, index)) return null;
    return remotePreviewUrl(candidate.href, source);
  } catch { return null; }
}

export async function discoverNewsIndex(source: Source, routeKey: string, fetcher: typeof fetch): Promise<{
  articles: DiscoveredArticle[]; items_seen: number; items_invalid: number;
}> {
  const index = NEWS_INDEXES.find(candidate => candidate.route_key === routeKey);
  if (!index || configuredNewsIndexRoute(source) !== routeKey) throw new ScanError('news_index_config_mismatch');
  const { html, url } = await fetchPublisherIndex(index.url, fetcher, {
    maxBytes: index.maxBytes, errorPrefix: 'news_index_',
    permittedUrl: target => listingUrl(target, index, source),
  });
  const kcl = index.source_key === 'kings-college-london';
  const seen = new Set<string>();
  const articles: DiscoveredArticle[] = [];
  let invalid = 0;

  // Both first pages are rendered server-side in recent-first order.
  // Only the card's headline, date and image fields are processed.
  for (const element of descendants(parse(html, { scriptingEnabled: true }))) {
    if (!('tagName' in element)) continue;
    const isCard = kcl
      ? element.tagName === 'div' && attr(element, 'class')?.split(/\s+/)
        .some(name => name.startsWith('NewsListItemstyled__NewsListItemStyled-'))
      : element.tagName === 'a' && hasClass(element, 'navbar10_blog-item') && hasClass(element, 'is-knowledge-hub');
    if (!isCard) continue;
    const card = kcl ? kclCard(element) : uk100Card(element);
    let original: string | null = null;
    if (card.href) {
      try {
        const candidate = new URL(card.href, url).href;
        if (newsIndexSourceMatches(candidate, source)) original = candidate;
      } catch { /* Count malformed card URLs below. */ }
    }
    if (!original || !card.title || card.title.length > 500) { invalid++; continue; }
    const canonical = canonicalizeUrl(original, source);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    articles.push({
      canonical_url: canonical, canonical_url_hash: await canonicalUrlHash(canonical),
      original_url: original, title: card.title, author: null, publisher: source.name,
      published_at: publisherPublicationDate(card.date ?? null), categories: [], title_context: null,
      preview_url: listingImage(card.image, url, source, index, canonical),
      display_title: null, display_title_origin: null, preview_metadata_checked_at: null,
    });
    if (articles.length === MAX_ITEMS) break;
  }
  if (!articles.length) throw new ScanError('news_index_no_valid_cards');
  return { articles, items_seen: articles.length + invalid, items_invalid: invalid };
}
