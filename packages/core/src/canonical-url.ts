const trackingKeys = new Set(['fbclid', 'gclid', 'dclid', 'msclkid', 'mc_cid', 'mc_eid']);

export type PublisherDomainIdentity = {
  canonical_url?: string;
  source_key: string;
  canonical_domain: string;
};

type PublisherDomainInput = string | PublisherDomainIdentity;

// Alternate publisher domains accepted for article URLs. Image URLs are still validated
// through remotePreviewUrl and the publisher/CDN allow-list below.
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

const sourcePreviewImageHostnames: Readonly<Record<string, readonly string[]>> = {
  'bbc-news': ['ichef.bbci.co.uk'],
  'sky-news': ['e3.365dm.com'],
  'the-guardian': ['i.guim.co.uk'],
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
export type ExactArticleImageEvidence = {
  article: string;
  image: string;
  selectedImage?: string;
  publisher: string;
};
export type ImagePlatformTenants = Partial<Record<ImagePlatform, string | null>> & {
  exactArticleImage?: ExactArticleImageEvidence;
};
export type StoredPreviewIdentity = PublisherDomainIdentity & {
  og_image_url?: string | null;
  image_platform_provenance?: string | null;
};

const SITE_ID = /^[a-f0-9]{24}$/i;
const SHOPIFY_STORE_NAMESPACE = /^[0-9]+\/[0-9]+\/[0-9]+\/[0-9]+$/;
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

export function imagePlatformSiteId(value: unknown, platform: ImagePlatform = 'squarespace'): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (platform === 'shopify') return SHOPIFY_STORE_NAMESPACE.test(value) ? value : undefined;
  return SITE_ID.test(value) ? value.toLowerCase() : undefined;
}

function normalisedExactArticleImageUrl(declaredImage: string): string | null {
  const url = safeImageUrl(declaredImage);
  if (!url) return null;
  const shared = sharedImageCdns.get(url.hostname);
  if (shared?.platform !== 'squarespace' || url.protocol !== 'http:') return null;
  const [, site, asset] = shared.path.exec(url.pathname) ?? [];
  if (!site || !validAssetPath(asset)) return null;
  return declaredImage.replace(/^http:/i, 'https:');
}

function exactArticleImageSelectionMatches(evidence: ExactArticleImageEvidence,
  candidateImage: string): boolean {
  const normalisedImage = normalisedExactArticleImageUrl(evidence.image);
  const selectedImage = normalisedImage ?? evidence.image;
  if (evidence.selectedImage !== undefined && evidence.selectedImage !== selectedImage) return false;
  return candidateImage === evidence.image || candidateImage === selectedImage;
}

export function exactArticleImageEvidenceMatches(image: string,
  source: PublisherDomainIdentity, evidence: ExactArticleImageEvidence | undefined): boolean {
  return Boolean(evidence && evidence.article === source.canonical_url &&
    evidence.publisher === normaliseDomain(source.canonical_domain) &&
    exactArticleImageSelectionMatches(evidence, image));
}

export function previewImageProvenance(image: string | null, source: PublisherDomainIdentity,
  tenants?: ImagePlatformTenants): string | null {
  const squarespace = tenants?.squarespace === null ? null : imagePlatformSiteId(tenants?.squarespace, 'squarespace');
  const webflow = tenants?.webflow === null ? null : imagePlatformSiteId(tenants?.webflow, 'webflow');
  const shopify = tenants?.shopify === null ? null : imagePlatformSiteId(tenants?.shopify, 'shopify');
  const inspected = image ? inspectPreviewImageUrl(image, source, undefined, tenants) : null;
  const selectedImage = inspected?.url ?? null;
  if (inspected?.url && inspected.platform === 'shopify' && inspected.tenantId && shopify === undefined && !tenants?.exactArticleImage) {
    tenants = { ...tenants, shopify: inspected.tenantId };
  }
  const verifiedShopify = tenants?.shopify === null ? null : imagePlatformSiteId(tenants?.shopify, 'shopify');
  const exactEvidence = tenants?.exactArticleImage;
  const exactArticleImage = selectedImage && exactArticleImageEvidenceMatches(selectedImage, source, exactEvidence)
    ? { ...exactEvidence!, selectedImage } : undefined;
  return selectedImage && (exactArticleImage || squarespace !== undefined || webflow !== undefined ||
      verifiedShopify !== undefined) ? JSON.stringify({
    image: selectedImage, publisher: normaliseDomain(source.canonical_domain),
    ...(exactArticleImage ? { exactArticleImage } : {}),
    tenants: {
      squarespace, webflow,
      ...(verifiedShopify !== undefined ? { shopify: verifiedShopify } : {}),
    },
  }) : null;
}

export function storedImagePlatformTenants(source: StoredPreviewIdentity): ImagePlatformTenants | undefined {
  if (!source.image_platform_provenance || !source.og_image_url) return undefined;
  try {
    const stored = JSON.parse(source.image_platform_provenance);
    const storedImage = source.og_image_url;
    if (stored.image !== storedImage ||
        stored.publisher !== normaliseDomain(source.canonical_domain) || !stored.tenants) return undefined;
    const exact = stored.exactArticleImage as ExactArticleImageEvidence | undefined;
    const storedSelectionMatches = exact && (exact.selectedImage === storedImage ||
      exact.selectedImage === undefined && exact.image === storedImage);
    const exactArticleImage = exact && storedSelectionMatches && source.canonical_url &&
      exact.article === source.canonical_url && exact.publisher === stored.publisher &&
      exactArticleImageSelectionMatches(exact, storedImage)
      ? { article: exact.article, image: exact.image, selectedImage: storedImage,
        publisher: exact.publisher } : undefined;
    return {
      ...(exactArticleImage ? { exactArticleImage } : {}),
      squarespace: stored.tenants.squarespace === null ? null : imagePlatformSiteId(stored.tenants.squarespace, 'squarespace'),
      webflow: stored.tenants.webflow === null ? null : imagePlatformSiteId(stored.tenants.webflow, 'webflow'),
      ...(stored.tenants.shopify !== undefined ? {
        shopify: stored.tenants.shopify === null ? null : imagePlatformSiteId(stored.tenants.shopify, 'shopify'),
      } : {}),
    };
  } catch { return undefined; }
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

export function isPublisherTenantImageCdnUrl(url: string): boolean {
  return publisherTenantImageCdns.has(new URL(url).hostname);
}

export function isSharedPlatformImageUrl(raw: string): boolean {
  const url = safeImageUrl(raw);
  return Boolean(url && sharedImageCdns.has(url.hostname));
}

export function requiresImageDomainCheck(url: string): boolean {
  const { hostname } = new URL(url);
  return hostname === CNA_IMAGE_HOST || publisherTenantImageCdns.has(hostname) ||
    sharedImageCdns.has(hostname) || WORDPRESS_PHOTON_HOSTS.has(hostname) || hostname === 'substackcdn.com';
}

const SUBSTACK_DELIVERY_HOST = 'substackcdn.com';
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

export function isSubstackDeliveryImageUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && url.hostname === SUBSTACK_DELIVERY_HOST;
  } catch { return false; }
}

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

function inspectSubstackDelivery(raw: unknown, source: PublisherDomainInput):
  { url: string; reason?: never; rejectedHost?: never } |
  { url?: never; reason: PreviewUrlFailure; rejectedHost?: string } | null {
  if (typeof raw !== 'string' || !/^https:\/\/substackcdn\.com(?:\/|$)/i.test(raw)) return null;
  if (raw.length > 2048 || /[\s\u0000-\u001f\u007f\\#]/.test(raw)) {
    return { reason: 'invalid_preview_image_url', rejectedHost: SUBSTACK_DELIVERY_HOST };
  }
  if (!isSubstackPublisherDomain(source)) return { reason: 'invalid_preview_image_host', rejectedHost: SUBSTACK_DELIVERY_HOST };
  let delivery: URL;
  try { delivery = new URL(raw); }
  catch { return { reason: 'invalid_preview_image_url', rejectedHost: SUBSTACK_DELIVERY_HOST }; }
  if (delivery.protocol !== 'https:' || delivery.hostname !== SUBSTACK_DELIVERY_HOST || delivery.username ||
      delivery.password || delivery.port || delivery.search || delivery.hash) {
    return { reason: 'invalid_preview_image_url', rejectedHost: SUBSTACK_DELIVERY_HOST };
  }
  if (!/^\/image\/fetch\//.test(delivery.pathname)) {
    return { reason: 'invalid_preview_image_path', rejectedHost: SUBSTACK_DELIVERY_HOST };
  }
  if (!substackOriginFromDelivery(raw)) {
    return { reason: 'invalid_preview_image_path', rejectedHost: SUBSTACK_DELIVERY_HOST };
  }
  return { url: raw };
}

export function imageDomainCheckTargets(rawUrl: string): string[] {
  const url = new URL(rawUrl);
  const targets = [url.href];
  if (url.hostname === SUBSTACK_DELIVERY_HOST) {
    const origin = substackOriginFromDelivery(rawUrl);
    if (origin) targets.push(origin);
  }
  if (WORDPRESS_PHOTON_HOSTS.has(url.hostname)) {
    const origin = /^\/([a-z0-9.-]+)\/wp-content\/uploads\/(.+)$/i.exec(url.pathname)?.[1];
    if (origin) targets.push(`https://${origin}/`);
  }
  return targets;
}

export type PreviewUrlFailure = 'invalid_preview_image_url' | 'invalid_preview_image_host' |
  'invalid_preview_image_path' | 'preview_image_tenant_missing' | 'preview_image_tenant_conflict';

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
  if (/\\|%(?:0[0-9a-f]|1[0-9a-f]|7f|2e|2f|5c|25)|(?:^|\/)\.{1,2}(?:\/|$)/i.test(rawPath)) return null;
  const authority = /^(?:https?:)?\/\/([^/?#]*)/i.exec(raw)?.[1];
  if (authority !== undefined && (!authority || /[:@%]/.test(authority))) return null;
  if (/^[a-z][a-z\d+.-]*:/i.test(raw) && authority === undefined) return null;
  try {
    const url = new URL(raw, baseUrl);
    const host = url.hostname;
    // Preview destinations must be public DNS names on an allowed publisher or CDN.
    if (url.username || url.password || url.port || host.length > 253 || !host.includes('.') ||
        !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
        /(?:^|\.)(?:localhost|local|localdomain|internal|lan|home|onion)$|\.$|^(?:[0-9]+\.){3}[0-9]+$/.test(host)) return null;
    return url;
  } catch { return null; }
}

export function inspectPreviewImageUrl(raw: unknown, source: PublisherDomainInput, baseUrl?: string,
  tenants?: ImagePlatformTenants): { url: string; reason?: never; rejectedHost?: never; platform?: ImagePlatform; tenantId?: string } |
  { url?: never; reason: PreviewUrlFailure; rejectedHost?: string } {
  const substack = inspectSubstackDelivery(raw, source);
  if (substack) return substack;
  const url = safeImageUrl(raw, baseUrl);
  if (!url) return { reason: 'invalid_preview_image_url' };
  const { hostname, pathname } = url;
  const shared = sharedImageCdns.get(hostname);
  // Absolute publisher URLs may carry signed queries. Preserve their spelling.
  const selected = typeof raw === 'string' && /^https?:\/\//i.test(raw) ? raw : url.href;
  const legacy = shared?.platform === 'squarespace' && url.protocol === 'http:';
  if (url.protocol !== 'https:' && !legacy) return { reason: 'invalid_preview_image_url', rejectedHost: hostname };
  const domain = normaliseDomain(typeof source === 'string' ? source : source.canonical_domain);
  const reject = (reason: PreviewUrlFailure) => ({ reason, rejectedHost: hostname });
  if (typeof source !== 'string' && source.source_key === 'the-guardian') {
    return hostname === 'i.guim.co.uk' ? { url: selected } : reject('invalid_preview_image_host');
  }
  if (shared) {
    const [, site, asset] = shared.path.exec(pathname) ?? [];
    if (!site || !validAssetPath(asset)) return reject('invalid_preview_image_path');
    const verified = verifiedPlatformTenants.get(domain)?.[shared.platform] ?? [];
    const observed = tenants?.[shared.platform];
    if (observed === null) return reject('preview_image_tenant_conflict');
    const tenantId = site.toLowerCase();
    for (const [owner, platforms] of verifiedPlatformTenants) {
      if (owner !== domain && platforms[shared.platform]?.includes(tenantId)) {
        return reject('preview_image_tenant_conflict');
      }
    }
    // Explicit contradictory tenant authority still wins over exact-asset evidence.
    if (observed && [...verifiedPlatformTenants].some(([owner, platforms]) =>
        owner !== domain && platforms[shared.platform]?.includes(observed))) {
      return reject('preview_image_tenant_conflict');
    }
    const exact = tenants?.exactArticleImage;
    const exactMatch = typeof source !== 'string' && Boolean(source.canonical_url) &&
      exact?.article === source.canonical_url && exact?.publisher === domain && exact &&
      exactArticleImageSelectionMatches(exact, selected);
    if (!verified.length && !observed && !exactMatch) return reject('preview_image_tenant_missing');
    if (tenantId !== observed && !verified.includes(tenantId) && !exactMatch) return reject('preview_image_tenant_conflict');
    if (verified.length && observed && !verified.includes(observed) && (verified.includes(tenantId) || exactMatch)) {
      return reject('preview_image_tenant_conflict');
    }
    const normalised = legacy ? normalisedExactArticleImageUrl(selected) : selected;
    if (!normalised) return reject('invalid_preview_image_url');
    return { url: normalised, platform: shared.platform, tenantId };
  }
  if (WORDPRESS_PHOTON_HOSTS.has(hostname)) {
    const match = /^\/([a-z0-9.-]+)\/wp-content\/uploads\/(.+)$/i.exec(pathname);
    if (!match?.[1] || !matchedPublisherDomain(match[1], source)) return reject('invalid_preview_image_host');
    const assetValid = validAssetPath(match[2]);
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
    return assetValid && queryAllowed ? { url: selected } : reject('invalid_preview_image_path');
  }
  const tenant = publisherTenantImageCdns.get(hostname);
  if (tenant) {
    if (typeof source === 'string' || domain !== tenant.publisher) return reject('invalid_preview_image_host');
    if (hostname === 's.hdnux.com') {
      if (url.search) return reject('invalid_preview_image_path');
      return tenant.path.test(pathname) ? { url: selected } : reject('invalid_preview_image_path');
    }
    if (hostname === 'wp.theyorkmix.com') {
      if (url.search) return reject('invalid_preview_image_path');
      const asset = tenant.path.exec(pathname)?.[1];
      return asset && validAssetPath(asset) ? { url: selected } : reject('invalid_preview_image_path');
    }
    return tenant.path.test(pathname) ? { url: selected } : reject('invalid_preview_image_path');
  }
  if (hostname === CNA_IMAGE_HOST) {
    if (typeof source === 'string' || domain !== 'channelnewsasia.com') return reject('invalid_preview_image_host');
    const namespace = pathname.indexOf(CNA_IMAGE_NAMESPACE);
    return pathname.startsWith('/image/upload/') && namespace >= '/image/upload'.length &&
      /[^/]/.test(pathname.slice(namespace + CNA_IMAGE_NAMESPACE.length))
      ? { url: selected } : reject('invalid_preview_image_path');
  }
  if (matchedPublisherDomain(hostname, source) || typeof source !== 'string' && (
    (Object.hasOwn(sourcePreviewImageHostnames, source.source_key) &&
      sourcePreviewImageHostnames[source.source_key]!.includes(hostname)) ||
    (Object.hasOwn(publisherDomainPreviewImageHostnames, domain) &&
      publisherDomainPreviewImageHostnames[domain]!.includes(hostname)))) return { url: selected };
  return reject('invalid_preview_image_host');
}

export function remotePreviewUrl(raw: unknown, source: PublisherDomainInput, baseUrl?: string,
  tenants?: ImagePlatformTenants): string | null {
  return inspectPreviewImageUrl(raw, source, baseUrl, tenants).url ?? null;
}

export function storedRemotePreviewUrl(source: StoredPreviewIdentity): string | null {
  return remotePreviewUrl(source.og_image_url, source, undefined, storedImagePlatformTenants(source));
}

export function guardianRemotePreviewUrl(raw: unknown): string | null {
  return remotePreviewUrl(raw, { source_key: 'the-guardian', canonical_domain: 'theguardian.com' });
}
