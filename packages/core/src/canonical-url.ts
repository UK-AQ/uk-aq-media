const trackingKeys = new Set(['fbclid', 'gclid', 'dclid', 'msclkid', 'mc_cid', 'mc_eid']);

export type PublisherDomainIdentity = {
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

export function publisherDomains(source: PublisherDomainInput): readonly string[] {
  const canonicalDomain = normaliseDomain(
    typeof source === 'string' ? source : source.canonical_domain,
  );
  if (typeof source === 'string') return [canonicalDomain];
  const aliases = sourceDomainAliases[source.source_key] ?? [];
  return [canonicalDomain, ...aliases];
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

export type ImagePlatform = 'squarespace' | 'webflow';
export type ImagePlatformTenants = Partial<Record<ImagePlatform, string | null>>;
export type StoredPreviewIdentity = PublisherDomainIdentity & {
  og_image_url?: string | null;
  image_platform_provenance?: string | null;
};

const SITE_ID = /^[a-f0-9]{24}$/i;
const sharedImageCdns = new Map<string, { platform: ImagePlatform; path: RegExp }>([
  ['static1.squarespace.com', { platform: 'squarespace', path: /^\/static\/([a-fA-F0-9]{24})\/(.+)$/ }],
  ['images.squarespace-cdn.com', { platform: 'squarespace', path: /^\/content\/(?:v1\/)?([a-fA-F0-9]{24})\/(.+)$/ }],
  ['cdn.prod.website-files.com', { platform: 'webflow', path: /^\/([a-fA-F0-9]{24})\/(.+)$/ }],
]);

const verifiedPlatformTenants = new Map<string, Partial<Record<ImagePlatform, readonly string[]>>>([
  ['mumsforlungs.org', { squarespace: ['60fe62a6c0eb074f99a31664'] }],
  ['breathelondon-communities.org', { squarespace: ['67f93e370d213673ed23e496'] }],
  ['familiesforcleanair.org', { webflow: ['6a5c2ef397f2467acf4d41b7'] }],
  ['uk100.org', { webflow: ['695fd77a8911373012667194'] }],
  // DSAWSP first-party markup identifies the site and its original asset directory.
  ['dsawsp.org', { webflow: ['5ea151307882811ed02c4347', '5ea15130788281225d2c434e'] }],
]);

export function imagePlatformSiteId(value: unknown): string | undefined {
  return typeof value === 'string' && SITE_ID.test(value) ? value.toLowerCase() : undefined;
}

export function previewImageProvenance(image: string | null, source: PublisherDomainIdentity,
  tenants?: ImagePlatformTenants): string | null {
  const squarespace = tenants?.squarespace === null ? null : imagePlatformSiteId(tenants?.squarespace);
  const webflow = tenants?.webflow === null ? null : imagePlatformSiteId(tenants?.webflow);
  return image && (squarespace !== undefined || webflow !== undefined) ? JSON.stringify({
    image, publisher: normaliseDomain(source.canonical_domain), tenants: { squarespace, webflow },
  }) : null;
}

export function storedImagePlatformTenants(source: StoredPreviewIdentity): ImagePlatformTenants | undefined {
  if (!source.image_platform_provenance || !source.og_image_url) return undefined;
  try {
    const stored = JSON.parse(source.image_platform_provenance);
    if (stored.image !== source.og_image_url ||
        stored.publisher !== normaliseDomain(source.canonical_domain) || !stored.tenants) return undefined;
    return {
      squarespace: stored.tenants.squarespace === null ? null : imagePlatformSiteId(stored.tenants.squarespace),
      webflow: stored.tenants.webflow === null ? null : imagePlatformSiteId(stored.tenants.webflow),
    };
  } catch { return undefined; }
}

const CNA_IMAGE_HOST = 'dam.mediacorp.sg';
const CNA_IMAGE_NAMESPACE = '/mediacorp/cna/image/';

const publisherTenantImageCdns = new Map([
  ['content.presspage.com', {
    publisher: 'manchester.ac.uk',
    path: /^\/uploads\/1369\/(?:[^/]+\/)*[^/]+$/,
  }],
  ['assets.nationbuilder.com', {
    publisher: 'labourhome.co.uk',
    path: /^\/labourhome\/pages\/[0-9]+\/meta_images\/original\/[^/]+$/,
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
  return hostname === CNA_IMAGE_HOST || publisherTenantImageCdns.has(hostname) || sharedImageCdns.has(hostname);
}

type PreviewUrlFailure = 'invalid_preview_image_url' | 'invalid_preview_image_host' |
  'invalid_preview_image_path' | 'preview_image_tenant_missing' | 'preview_image_tenant_conflict';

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
  tenants?: ImagePlatformTenants): { url: string; reason?: never; platform?: ImagePlatform; tenantId?: string } |
  { url?: never; reason: PreviewUrlFailure } {
  const url = safeImageUrl(raw, baseUrl);
  if (!url) return { reason: 'invalid_preview_image_url' };
  const { hostname, pathname } = url;
  const shared = sharedImageCdns.get(hostname);
  // Absolute publisher URLs may carry signed queries. Preserve their spelling.
  const selected = typeof raw === 'string' && /^https?:\/\//i.test(raw) ? raw : url.href;
  const legacy = shared?.platform === 'squarespace' && url.protocol === 'http:';
  if (url.protocol !== 'https:' && !legacy) return { reason: 'invalid_preview_image_url' };
  const domain = normaliseDomain(typeof source === 'string' ? source : source.canonical_domain);
  if (shared) {
    const [, site, asset] = shared.path.exec(pathname) ?? [];
    let assetPath: string;
    try { assetPath = decodeURIComponent(asset ?? ''); }
    catch { return { reason: 'invalid_preview_image_path' }; }
    if (!site || assetPath.startsWith('/') || assetPath.includes('//') ||
        !/\.(?:avif|gif|jpe?g|png|webp)$/i.test(assetPath) ||
        /(?:^|\/)(?:avatars?|favicons?|templates?|css|scripts?|profiles?|fonts?|icons?|logos?)(?:\/|[._-]|$)/i.test(assetPath) ||
        /[\u0000-\u001f\u007f]/.test(assetPath)) return { reason: 'invalid_preview_image_path' };
    const verified = verifiedPlatformTenants.get(domain)?.[shared.platform] ?? [];
    const observed = tenants?.[shared.platform];
    if (observed === null) return { reason: 'preview_image_tenant_conflict' };
    if (!verified.length && !observed) return { reason: 'preview_image_tenant_missing' };
    const tenantId = site.toLowerCase();
    for (const [owner, platforms] of verifiedPlatformTenants) {
      if (owner !== domain && platforms[shared.platform]?.includes(tenantId)) {
        return { reason: 'preview_image_tenant_conflict' };
      }
    }
    if (tenantId !== observed && !verified.includes(tenantId)) return { reason: 'preview_image_tenant_conflict' };
    if (verified.includes(tenantId) && observed && !verified.includes(observed)) {
      return { reason: 'preview_image_tenant_conflict' };
    }
    return { url: legacy ? selected.replace(/^http:/i, 'https:') : selected, platform: shared.platform, tenantId };
  }
  const tenant = publisherTenantImageCdns.get(hostname);
  if (tenant) {
    if (typeof source === 'string' || domain !== tenant.publisher) return { reason: 'invalid_preview_image_host' };
    return tenant.path.test(pathname) ? { url: selected } : { reason: 'invalid_preview_image_path' };
  }
  if (hostname === CNA_IMAGE_HOST) {
    if (typeof source === 'string' || domain !== 'channelnewsasia.com') return { reason: 'invalid_preview_image_host' };
    const namespace = pathname.indexOf(CNA_IMAGE_NAMESPACE);
    return pathname.startsWith('/image/upload/') && namespace >= '/image/upload'.length &&
      /[^/]/.test(pathname.slice(namespace + CNA_IMAGE_NAMESPACE.length))
      ? { url: selected } : { reason: 'invalid_preview_image_path' };
  }
  if (typeof source !== 'string' && source.source_key === 'the-guardian') {
    return hostname === 'i.guim.co.uk' ? { url: selected } : { reason: 'invalid_preview_image_host' };
  }
  if (matchedPublisherDomain(hostname, source) || typeof source !== 'string' && (
    (Object.hasOwn(sourcePreviewImageHostnames, source.source_key) &&
      sourcePreviewImageHostnames[source.source_key]!.includes(hostname)) ||
    (Object.hasOwn(publisherDomainPreviewImageHostnames, domain) &&
      publisherDomainPreviewImageHostnames[domain]!.includes(hostname)))) return { url: selected };
  return { reason: 'invalid_preview_image_host' };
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
