const trackingKeys = new Set(['fbclid', 'gclid', 'dclid', 'msclkid', 'mc_cid', 'mc_eid']);

export type PublisherDomainIdentity = {
  canonical_url?: string;
  source_key: string;
  canonical_domain: string;
};

type PublisherDomainInput = string | PublisherDomainIdentity;

// Alternate publisher domains accepted for article URLs.
const sourceDomainAliases: Readonly<Record<string, readonly string[]>> = {
  'the-independent': ['independent.co.uk'],
  'bbc-news': ['bbc.com'],
};

function normaliseDomain(domain: string): string {
  return domain.toLowerCase().replace(/^www\./, '');
}

export function isAolPublisherDomain(source: PublisherDomainInput): boolean {
  const domain = normaliseDomain(typeof source === 'string' ? source : source.canonical_domain);
  return domain === 'aol.com' || domain === 'aol.co.uk';
}

export function publisherDomains(source: PublisherDomainInput): readonly string[] {
  const canonicalDomain = normaliseDomain(
    typeof source === 'string' ? source : source.canonical_domain,
  );
  if (typeof source === 'string') return [canonicalDomain];
  const aliases = sourceDomainAliases[source.source_key] ?? [];
  return [canonicalDomain, ...aliases];
}

export function isSubstackPublisherDomain(source: PublisherDomainInput): boolean {
  const domain = normaliseDomain(typeof source === 'string' ? source : source.canonical_domain);
  return domain === 'substack.com' || domain.endsWith('.substack.com');
}

export function isSubstackInboxUrl(raw: unknown, source: PublisherDomainInput): boolean {
  if (!isSubstackPublisherDomain(source) || typeof raw !== 'string') return false;
  try {
    const url = new URL(raw);
    const hostname = normaliseDomain(url.hostname);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      (hostname === 'substack.com' || hostname.endsWith('.substack.com')) &&
      /^\/inbox\/post\/[1-9]\d*\/?$/.test(url.pathname);
  } catch { return false; }
}

export function isPublicSubstackArticleUrl(raw: unknown, source: PublisherDomainInput): boolean {
  if (!isSubstackPublisherDomain(source) || typeof raw !== 'string' || isSubstackInboxUrl(raw, source)) return false;
  const publisherDomain = normaliseDomain(typeof source === 'string' ? source : source.canonical_domain);
  if (publisherDomain === 'substack.com') return false;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      normaliseDomain(url.hostname) === publisherDomain && /^\/p\/[a-z0-9][a-z0-9-]*(?:\/|$)/i.test(url.pathname);
  } catch { return false; }
}

// Trusted SQL expressions only. Keep dashboard domain decisions aligned with
// the same existing alias catalogue used for article ownership validation.
export function publisherDomainsSql(sourceKey: string, canonicalDomain: string): string {
  return `(CASE ${sourceKey} ${Object.entries(sourceDomainAliases).map(([key, aliases]) =>
    `WHEN '${key}' THEN json_array(${canonicalDomain}, ${aliases.map(domain => `'${domain}'`).join(', ')})`)
    .join(' ')} ELSE json_array(${canonicalDomain}) END)`;
}

function matchedPublisherDomain(hostname: string, source: PublisherDomainInput): string | null {
  const candidate = hostname.toLowerCase().replace(/^www\./, '');
  return publisherDomains(source).find(domain =>
    candidate === domain || candidate.endsWith(`.${domain}`)) ?? null;
}

export function canonicalizeUrl(raw: string, source: PublisherDomainInput): string {
  const url = new URL(raw);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) {
    throw new Error('invalid_article_url');
  }
  // Collapse only the www form of the matched current/legacy publisher domain. Other
  // publisher subdomains retain their identity, as do meaningful query parameters.
  const canonicalDomain = publisherDomains(source)[0]!;
  const candidateDomain = normaliseDomain(url.hostname);
  const matchedDomain = candidateDomain === canonicalDomain ? canonicalDomain
    : publisherDomains(source).slice(1).find(domain =>
      candidateDomain === domain || candidateDomain.endsWith(`.${domain}`)) ?? null;
  if (!matchedDomain) throw new Error('off_source_article_url');
  if (normaliseDomain(url.hostname) === matchedDomain) url.hostname = matchedDomain;
  url.protocol = 'https:';
  url.hash = '';
  const sourceKey = typeof source === 'string' ? null : source.source_key;
  for (const key of [...url.searchParams.keys()]) {
    const normalisedKey = key.toLowerCase();
    if (normalisedKey.startsWith('utm_') || trackingKeys.has(normalisedKey) ||
        (sourceKey === 'openaq' && normalisedKey === 'source')) {
      url.searchParams.delete(key);
    }
  }
  url.searchParams.sort();
  // AQN WordPress permalinks use a trailing slash. Do not rewrite other publishers.
  if (canonicalDomain === 'airqualitynews.com' && !url.pathname.endsWith('/') &&
      !/\.[a-z0-9]+$/i.test(url.pathname)) url.pathname += '/';
  return url.href;
}

export async function canonicalUrlHash(url: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function publisherHttpsUrl(raw: unknown, source: PublisherDomainInput): string | null {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      matchedPublisherDomain(url.hostname, source) !== null ? url.href : null;
  } catch { return null; }
}

// The host tables below are ownership evidence for undeclared fallback images only
// (visible page images, listing cards and feed-body images). See fallbackImageUrl.
const sourcePreviewImageHostnames: Readonly<Record<string, readonly string[]>> = {
  'bbc-news': ['ichef.bbci.co.uk'],
  'sky-news': ['e3.365dm.com'],
  openaq: ['cdn-images-1.medium.com'],
  'phys-org': ['scx2.b-cdn.net'],
};

const publisherDomainPreviewImageHostnames: Readonly<Record<string, readonly string[]>> = {
  'cambridge-news.co.uk': ['i2-prod.liverpoolecho.co.uk'],
  'bbc.co.uk': ['ichef.bbci.co.uk'],
  'bbc.com': ['ichef.bbci.co.uk'],
  'cleanairfund.org': ['s40026.pcdn.co'],
  'opb.org': ['opb-opb-prod.cdn.arcpublishing.com'],
};

const WORDPRESS_PHOTON_HOSTS = new Set(['i0.wp.com', 'i1.wp.com', 'i2.wp.com', 'i3.wp.com']);

export type ImagePlatform = 'squarespace' | 'webflow' | 'shopify';
export type ImagePlatformTenants = Partial<Record<ImagePlatform, string | null>>;
type OperatorExactImageEvidence = {
  article: string;
  sourceKey: string;
  image: string;
  publisher: string;
  confirmed: true;
};
export type StoredPreviewIdentity = PublisherDomainIdentity & {
  og_image_url?: string | null;
  image_platform_provenance?: string | null;
};

const SITE_ID = /^[a-f0-9]{24}$/i;
const sharedImageCdns = new Map<string, { platform: ImagePlatform; path: RegExp }>([
  ['static1.squarespace.com', { platform: 'squarespace', path: /^\/static\/([a-fA-F0-9]{24})\/(.+)$/ }],
  ['images.squarespace-cdn.com', { platform: 'squarespace', path: /^\/content\/(?:v1\/)?([a-fA-F0-9]{24})\/(.+)$/ }],
  ['cdn.prod.website-files.com', { platform: 'webflow', path: /^\/([a-fA-F0-9]{24})\/(.+)$/ }],
  ['cdn.shopify.com', { platform: 'shopify', path: /^\/s\/files\/([0-9]+\/[0-9]+\/[0-9]+\/[0-9]+)\/(articles\/.+)$/ }],
]);

const verifiedPlatformTenants = new Map<string, Partial<Record<ImagePlatform, readonly string[]>>>([
  ['mumsforlungs.org', { squarespace: ['60fe62a6c0eb074f99a31664'] }],
  ['breathelondon-communities.org', { squarespace: ['67f93e370d213673ed23e496'] }],
  ['familiesforcleanair.org', { webflow: ['6a5c2ef397f2467acf4d41b7'] }],
  ['uk100.org', { webflow: ['695fd77a8911373012667194'] }],
  // DSAWSP first-party markup identifies the site and its original asset directory.
  ['dsawsp.org', { webflow: ['5ea151307882811ed02c4347', '5ea15130788281225d2c434e'] }],
  ['iqair.com', { shopify: ['1/0677/4059/8571'] }],
]);

export function imagePlatformSiteId(value: unknown): string | undefined {
  return typeof value === 'string' && SITE_ID.test(value) ? value.toLowerCase() : undefined;
}

/** The exact image URL an authenticated operator selected for an article. */
export function operatorSelectedImageUrl(raw: unknown): string | null {
  return typeof raw === 'string' && /^https:/i.test(raw) ? publicImageUrl(raw) : null;
}

export function operatorSelectedImageProvenance(image: string, source: PublisherDomainIdentity): string {
  const publisher = normaliseDomain(source.canonical_domain);
  // The empty tenants record keeps protected choices readable by the previous release on rollback.
  return JSON.stringify({ image, publisher, operatorExactImage: { article: source.canonical_url,
    sourceKey: source.source_key, image, publisher, confirmed: true }, tenants: {} });
}

/** Undefined without an operator selection; false when it belongs to another article, source or URL. */
function operatorSelectionMatches(source: StoredPreviewIdentity): boolean | undefined {
  if (!source.image_platform_provenance) return undefined;
  try {
    const operator = JSON.parse(source.image_platform_provenance).operatorExactImage as
      OperatorExactImageEvidence | undefined;
    if (!operator) return undefined;
    return operator.confirmed === true && operator.article === source.canonical_url &&
      operator.sourceKey === source.source_key && operator.image === source.og_image_url &&
      operator.publisher === normaliseDomain(source.canonical_domain);
  } catch { return false; }
}

export function isOperatorSelectedImage(source: StoredPreviewIdentity): boolean {
  return operatorSelectionMatches(source) === true;
}

const CNA_IMAGE_HOST = 'dam.mediacorp.sg';
const CNA_IMAGE_NAMESPACE = '/mediacorp/cna/image/';

const publisherTenantImageCdns = new Map([
  ['wp.theyorkmix.com', {
    publisher: 'yorkmix.com',
    path: /^\/wp-content\/uploads\/(.+)$/,
  }],
  ['images.wsj.net', {
    publisher: 'wsj.com',
    path: /^\/im-[0-9]+\/social$/,
  }],
  ['content.presspage.com', {
    publisher: 'manchester.ac.uk',
    path: /^\/uploads\/1369\/(?:[^/]+\/)*[^/]+$/,
  }],
  ['assets.nationbuilder.com', {
    publisher: 'labourhome.co.uk',
    path: /^\/labourhome\/pages\/[0-9]+\/meta_images\/original\/[^/]+$/,
  }],
  ['s.hdnux.com', {
    publisher: 'sfgate.com',
    path: /^\/photos\/\d{2}\/\d{2}\/\d{2}\/\d{2}\/\d+\/3\/rawImage\.jpg$/,
  }],
]);

const SUBSTACK_ORIGIN_HOST = 'substack-post-media.s3.amazonaws.com';
const SUBSTACK_TRANSFORMS = [
  /^\$s_![a-z0-9_-]{1,24}!$/i,
  /^f_(?:auto|webp|png|jpg|jpeg)$/i,
  /^q_(?:auto(?::(?:good|best|eco|low|medium))?|(?:[1-9]|[1-9]\d|100))$/i,
  /^fl_progressive(?::steep)?$/i,
  /^w_[1-9]\d{0,3}$/i,
  /^h_[1-9]\d{0,3}$/i,
  /^c_(?:limit|fill|crop)$/i,
];

function substackOriginFromDelivery(raw: string): string | null {
  const match = /^https:\/\/substackcdn\.com\/image\/fetch\/([^/?#]*)\/([^?#]+)$/i.exec(raw);
  if (!match) return null;
  const transforms = match[1] ? match[1].split(',') : [];
  if (!transforms.length || transforms.some(value => !SUBSTACK_TRANSFORMS.some(pattern => pattern.test(value))) ||
      new Set(transforms.map(value => value.startsWith('$s_!') ? '$s' : value.split('_', 1)[0]!.toLowerCase())).size !== transforms.length) {
    return null;
  }
  let decoded: string;
  try { decoded = decodeURIComponent(match[2]!); }
  catch { return null; }
  if (encodeURIComponent(decoded).toLowerCase() !== match[2]!.toLowerCase() || /[%\\\u0000-\u0020\u007f?#]/.test(decoded)) {
    return null;
  }
  try {
    const origin = new URL(decoded);
    const asset = origin.pathname.startsWith('/public/images/')
      ? origin.pathname.slice('/public/images/'.length) : '';
    if (origin.href !== decoded || origin.protocol !== 'https:' || origin.hostname !== SUBSTACK_ORIGIN_HOST ||
        origin.username || origin.password || origin.port || origin.search || origin.hash ||
        !asset || asset.includes('%') || asset.includes('\\') ||
        asset.split('/').some(part => !part || part === '.' || part === '..') || !validAssetPath(asset)) return null;
    return origin.href;
  } catch { return null; }
}

/** The image URL plus each origin embedded in it (resizers and proxies), for domain-block checks. */
export function imageDomainCheckTargets(rawUrl: string): string[] {
  const url = new URL(rawUrl);
  const targets = new Set([url.href]);
  let embedded = `${url.pathname}${url.search}`;
  for (let pass = 0; pass < 3; pass++) {
    embedded = embedded.replace(/%([2-7][0-9a-f])/gi, (_match, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)));
  }
  const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
  const host = `((?:${label}\\.)+${label})`;
  const add = (origin: string | undefined) => {
    if (origin && origin.toLowerCase().replace(/^www\./, '').includes('.')) targets.add(`https://${origin.toLowerCase()}/`);
  };
  for (const match of embedded.matchAll(new RegExp(`(?:https?:/{1,2}|=//)(?:[^/?#@\\s]*@)?${host}`, 'gi'))) add(match[1]);
  if (WORDPRESS_PHOTON_HOSTS.has(url.hostname)) add(new RegExp(`^/${host}/`, 'i').exec(url.pathname)?.[1]);
  return [...targets];
}

function validAssetPath(asset: string | undefined, requireExtension = true): boolean {
  if (!asset) return false;
  let assetPath: string;
  try { assetPath = decodeURIComponent(asset); }
  catch { return false; }
  return !assetPath.startsWith('/') && !assetPath.includes('//') &&
    (!requireExtension || /\.(?:avif|gif|jpe?g|png|webp)$/i.test(assetPath)) &&
    !/(?:^|\/)(?:avatars?|favicons?|templates?|css|scripts?|profiles?|fonts?|icons?|logos?)(?:\/|[._-]|$)/i.test(assetPath) &&
    !/[\u0000-\u001f\u007f]/.test(assetPath);
}

function safeImageUrl(raw: unknown, baseUrl?: string): URL | null {
  if (typeof raw !== 'string' || !raw || raw.length > 2048 || /[\s\u0000-\u001f\u007f#]/.test(raw)) return null;
  const rawPath = raw.split('?', 1)[0]!;
  if (/\\|%(?:0[0-9a-f]|1[0-9a-f]|7f|2e|5c)|(?:^|\/)\.{1,2}(?:\/|$)/i.test(rawPath)) return null;
  const authority = /^(?:https?:)?\/\/([^/?#]*)/i.exec(raw)?.[1];
  if (authority !== undefined && (!authority || /[:@%]/.test(authority))) return null;
  if (/^[a-z][a-z\d+.-]*:/i.test(raw) && authority === undefined) return null;
  try {
    const url = new URL(raw, baseUrl);
    const host = url.hostname;
    // Preview destinations must be public DNS names.
    if (url.username || url.password || url.port || host.length > 253 || !host.includes('.') ||
        !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
        /(?:^|\.)(?:localhost|local|localdomain|internal|lan|home|onion)$|\.$|^(?:[0-9]+\.){3}[0-9]+$/.test(host)) return null;
    return url;
  } catch { return null; }
}

/**
 * The rule for an article's own declared share or feed image, an operator-selected
 * image and any stored image: a safely parsed public HTTPS URL on any host.
 */
export function publicImageUrl(raw: unknown, baseUrl?: string): string | null {
  const url = safeImageUrl(raw, baseUrl);
  if (!url) return null;
  // Absolute publisher URLs may carry signed queries. Preserve their spelling.
  const selected = /^https?:\/\//i.test(raw as string) ? raw as string : url.href;
  if (url.protocol === 'https:') return selected;
  return sharedImageCdns.get(url.hostname)?.platform === 'squarespace'
    ? selected.replace(/^http:/i, 'https:') : null;
}

/**
 * The stricter rule for images the article did not declare: visible page images,
 * listing cards and feed-body images need evidence that the host serves this publisher.
 */
export function fallbackImageUrl(raw: unknown, source: PublisherDomainInput, baseUrl?: string,
  tenants?: ImagePlatformTenants): string | null {
  if (typeof raw === 'string' && /^https:\/\/substackcdn\.com(?:\/|$)/i.test(raw)) {
    return raw.length <= 2048 && isSubstackPublisherDomain(source) && substackOriginFromDelivery(raw) ? raw : null;
  }
  const selected = publicImageUrl(raw, baseUrl);
  if (!selected) return null;
  const url = new URL(selected);
  const { hostname, pathname } = url;
  if (/%(?:2f|25)/i.test(pathname)) return null;
  const domain = normaliseDomain(typeof source === 'string' ? source : source.canonical_domain);
  const shared = sharedImageCdns.get(hostname);
  if (shared) {
    const [, site, asset] = shared.path.exec(pathname) ?? [];
    if (!site || !validAssetPath(asset)) return null;
    const verified = verifiedPlatformTenants.get(domain)?.[shared.platform] ?? [];
    const observed = tenants?.[shared.platform];
    const tenantId = site.toLowerCase();
    if (observed === null || (!verified.length && !observed)) return null;
    for (const [owner, platforms] of verifiedPlatformTenants) {
      const owned = platforms[shared.platform];
      if (owner !== domain && (owned?.includes(tenantId) || observed && owned?.includes(observed))) return null;
    }
    if (tenantId !== observed && !verified.includes(tenantId)) return null;
    if (observed && !verified.includes(observed) && verified.includes(tenantId)) return null;
    return selected;
  }
  if (WORDPRESS_PHOTON_HOSTS.has(hostname)) {
    const match = /^\/([a-z0-9.-]+)\/wp-content\/uploads\/(.+)$/i.exec(pathname);
    if (!match?.[1] || !matchedPublisherDomain(match[1], source) || !validAssetPath(match[2])) return null;
    const queryAllowed = [...url.searchParams.entries()].every(([key, value]) => {
      const name = key.toLowerCase();
      if (name === 'w' || name === 'h' || name === 'quality') {
        const number = Number(value);
        return /^\d{1,4}$/.test(value) && number >= 1 && number <= (name === 'quality' ? 100 : 5000);
      }
      if (name === 'fit') return /^(?:crop|contain|cover|fill|max)$/i.test(value);
      if (name === 'resize') return /^\d{1,4}(?:,\d{1,4})?$/.test(value);
      if (name === 'strip' || name === 'ssl') return /^(?:0|1|true|false)$/i.test(value);
      return false;
    }) && new Set([...url.searchParams.keys()].map(key => key.toLowerCase())).size === [...url.searchParams.keys()].length;
    return queryAllowed ? selected : null;
  }
  const tenant = publisherTenantImageCdns.get(hostname);
  if (tenant) {
    if (typeof source === 'string' || domain !== tenant.publisher) return null;
    const exactPath = tenant.path.exec(pathname);
    if (!exactPath || (hostname === 's.hdnux.com' || hostname === 'wp.theyorkmix.com') && url.search ||
        hostname === 'wp.theyorkmix.com' && !validAssetPath(exactPath[1])) return null;
    return selected;
  }
  if (hostname === CNA_IMAGE_HOST) {
    if (typeof source === 'string' || domain !== 'channelnewsasia.com') return null;
    const namespace = pathname.indexOf(CNA_IMAGE_NAMESPACE);
    return pathname.startsWith('/image/upload/') && namespace >= '/image/upload'.length &&
      /[^/]/.test(pathname.slice(namespace + CNA_IMAGE_NAMESPACE.length)) ? selected : null;
  }
  return matchedPublisherDomain(hostname, source) || typeof source !== 'string' && (
    (Object.hasOwn(sourcePreviewImageHostnames, source.source_key) &&
      sourcePreviewImageHostnames[source.source_key]!.includes(hostname)) ||
    (Object.hasOwn(publisherDomainPreviewImageHostnames, domain) &&
      publisherDomainPreviewImageHostnames[domain]!.includes(hostname))) ? selected : null;
}

export function storedRemotePreviewUrl(source: StoredPreviewIdentity): string | null {
  return operatorSelectionMatches(source) === false ? null : publicImageUrl(source.og_image_url);
}
