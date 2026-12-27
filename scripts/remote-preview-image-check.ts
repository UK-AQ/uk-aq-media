import assert from 'node:assert/strict';
import {
  fallbackImageUrl, fetchRemotePreviewImage, imageDomainCheckTargets, isOperatorSelectedImage,
  operatorSelectedImageProvenance, operatorSelectedImageUrl, publicImageUrl, storedRemotePreviewUrl,
  type PublisherDomainIdentity,
} from '@uk-aq-media/core';

const openaq: PublisherDomainIdentity = {
  source_key: 'openaq', canonical_domain: 'openaq.medium.com',
};
const cambridgeNews: PublisherDomainIdentity = {
  source_key: 'discovered-publisher-7d08f774ec420c35',
  canonical_domain: 'cambridge-news.co.uk',
};
const cleanAirFund: PublisherDomainIdentity = {
  source_key: 'manual-clean-air-fund',
  canonical_domain: 'cleanairfund.org',
};
const unrelatedDynamicSource: PublisherDomainIdentity = {
  source_key: 'discovered-publisher-c592df415547ae79',
  canonical_domain: 'unrelated-news.example',
};
const bbcImageUrl = 'https://ichef.bbci.co.uk/ace/standard/240/cpsprodpb/example.jpg';
const cambridgeImageUrl = 'https://i2-prod.liverpoolecho.co.uk/article/example.jpg';
const initialUrl = 'https://cdn-images-1.medium.com/max/1024/1*SzapuwhysObdfvnB2Es4rw.png';
const resolvedUrl = 'https://cdn-images-1.medium.com/v2/resize:fit:1024/1*SzapuwhysObdfvnB2Es4rw.png';

function sequentialFetcher(responses: Response[], requested: string[],
  requestHeaders?: Headers[]): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    requested.push(String(input));
    if (requestHeaders) requestHeaders.push(new Headers(init?.headers));
    const response = responses.shift();
    if (!response) throw new Error('unexpected_fetch');
    return response;
  }) as typeof fetch;
}

function redirectResponse(location: string): Response {
  return { status: 301, headers: new Headers({ Location: location }), body: null } as Response;
}

async function redirectFailure(location: string): Promise<void> {
  const requested: string[] = [];
  const result = await fetchRemotePreviewImage(initialUrl, new AbortController().signal,
    sequentialFetcher([redirectResponse(location)], requested));
  assert.equal(result.response, null);
  assert.equal(result.failure, 'redirect', location);
  assert.deepEqual(requested, [initialUrl]);
}

// Visible, listing and feed-body images keep their publisher and tenant evidence.
assert.equal(fallbackImageUrl(initialUrl, openaq), initialUrl);
const cna = { source_key: 'manual-cna', canonical_domain: 'channelnewsasia.com' };
const cnaImage = 'https://dam.mediacorp.sg/image/upload/s--4PZhsJkb--/c_crop,h_900,w_1600,x_0,y_127/c_fill,g_auto,h_676,w_1200/fl_relative,g_south_east,l_mediacorp:cna:watermark:2023-11:afp_watermark_14112023,w_0.1/f_auto,q_auto/v1/mediacorp/cna/image/2025/01/31/000_36wt237.jpg?itok=uN5QoZ3c';
assert.equal(fallbackImageUrl(cnaImage, cna), cnaImage);
assert.equal(fallbackImageUrl(cnaImage, unrelatedDynamicSource), null);
for (const rejected of [
  cnaImage.replace('dam.mediacorp.sg', 'media.dam.mediacorp.sg'),
  cnaImage.replace('dam.mediacorp.sg', 'dam.mediacorp.sg:443'),
  cnaImage.replace('/image/upload/', '/video/upload/'),
  cnaImage.replace('/mediacorp/cna/image/', '/mediacorp/other/image/'),
  cnaImage.replace(/\/2025\/.*$/, '/'),
  cnaImage.replace('/mediacorp/cna/', '/mediacorp%2fcna/'),
  cnaImage.replace('/2025/', '/%2e%2e/image/2025/'),
]) assert.equal(fallbackImageUrl(rejected, cna), null, rejected);
const cnaInitial = 'https://www.channelnewsasia.com/photo.jpg';
const cnaRequests: string[] = [];
const cnaRedirect = await fetchRemotePreviewImage(cnaInitial, new AbortController().signal,
  sequentialFetcher([redirectResponse(cnaImage.replace('/v1/', '/v1/temp/%2e%2e/'))], cnaRequests));
assert.equal(cnaRedirect.failure, 'redirect');
assert.deepEqual(cnaRequests, [cnaInitial]);
assert.equal(fallbackImageUrl(resolvedUrl, openaq), resolvedUrl);
assert.equal(fallbackImageUrl(cambridgeImageUrl, cambridgeNews), cambridgeImageUrl);
assert.equal(fallbackImageUrl(
  'https://s40026.pcdn.co/wp-content/uploads/article-1200x875.jpeg.webp', cleanAirFund),
'https://s40026.pcdn.co/wp-content/uploads/article-1200x875.jpeg.webp');
assert.equal(fallbackImageUrl(cambridgeImageUrl, unrelatedDynamicSource), null);
const uk100Image = 'https://cdn.prod.website-files.com/695fd77a8911373012667194/article.png';
for (const source_key of ['uk100', 'manual-54fe264e4b18', 'discovered-publisher-uk100']) {
  const uk100 = { source_key, canonical_domain: 'uk100.org' };
  assert.equal(fallbackImageUrl(uk100Image, uk100), uk100Image);
  assert.equal(fallbackImageUrl(uk100Image.replace('695fd77a8911373012667194', 'other-tenant'), uk100), null);
}
assert.equal(fallbackImageUrl(uk100Image, unrelatedDynamicSource), null);
for (const rejected of [
  'http://i2-prod.liverpoolecho.co.uk/article/example.jpg',
  'https://user:pass@i2-prod.liverpoolecho.co.uk/article/example.jpg',
  'https://i2-prod.liverpoolecho.co.uk:443/article/example.jpg',
  'https://i2-prod.liverpoolecho.co.uk.attacker.example/article/example.jpg',
  'https://i3-prod.liverpoolecho.co.uk/article/example.jpg',
]) assert.equal(fallbackImageUrl(rejected, cambridgeNews), null, rejected);

// An article's declared share image and an operator's exact selection need no host evidence.
for (const accepted of [
  bbcImageUrl, cnaImage, cambridgeImageUrl,
  'https://ca-times.brightspotcdn.com/dims4/default/1/2147483647/strip/true/?url=https%3A%2F%2Fcalifornia-times-brightspot.s3.amazonaws.com%2Fa.jpg',
  'https://substackcdn.com/image/fetch/w_1200,f_auto/https%3A%2F%2Fsubstack-post-media.s3.amazonaws.com%2Fpublic%2Fimages%2Fa.jpeg',
  'https://cdn.prod.website-files.com/any-tenant/article%20image.png',
]) {
  assert.equal(publicImageUrl(accepted), accepted, accepted);
  assert.equal(operatorSelectedImageUrl(accepted), accepted, accepted);
}
assert.equal(publicImageUrl('http://static1.squarespace.com/static/a/photo.jpg'),
  'https://static1.squarespace.com/static/a/photo.jpg');
assert.equal(operatorSelectedImageUrl('http://static1.squarespace.com/static/a/photo.jpg'), null);
assert.equal(publicImageUrl('/share.jpg', 'https://publisher.example/article'), 'https://publisher.example/share.jpg');
for (const rejected of [
  'http://images.example.org/a.jpg', 'https://user:pass@images.example.org/a.jpg',
  'https://images.example.org:8443/a.jpg', 'https://images.example.org/a.jpg#fragment',
  'https://127.0.0.1/a.jpg', 'https://2130706433/a.jpg', 'https://[::1]/a.jpg', 'https://localhost/a.jpg',
  'https://intranet/a.jpg', 'https://images.internal/a.jpg', 'https://printer.local/a.jpg',
  'data:image/png;base64,AAAA', 'not a URL', '',
]) assert.equal(publicImageUrl(rejected), null, rejected);

// Embedded origins are checked against domain blocks on any host.
const embeddedHosts = (url: string) => imageDomainCheckTargets(url).map(target => new URL(target).hostname);
assert.deepEqual(embeddedHosts('https://resize.example.org/fit/https%3A%2F%2Fblocked.example.com%2Fa.jpg'),
  ['resize.example.org', 'blocked.example.com']);
assert.deepEqual(embeddedHosts('https://resize.example.org/?url=https%253A%252F%252Fblocked.example.com%252Fa.jpg'),
  ['resize.example.org', 'blocked.example.com']);
assert.deepEqual(embeddedHosts('https://i0.wp.com/blocked.example.com/a.jpg'), ['i0.wp.com', 'blocked.example.com']);
assert.deepEqual(embeddedHosts(bbcImageUrl), ['ichef.bbci.co.uk']);

const stored = { ...openaq, canonical_url: 'https://openaq.medium.com/article',
  og_image_url: 'https://images.example.org/chosen.jpg', image_platform_provenance: null as string | null };
assert.equal(storedRemotePreviewUrl(stored), stored.og_image_url);
assert.equal(isOperatorSelectedImage(stored), false);
const chosen = { ...stored, image_platform_provenance: operatorSelectedImageProvenance(stored.og_image_url, stored) };
assert.equal(storedRemotePreviewUrl(chosen), stored.og_image_url);
assert.equal(isOperatorSelectedImage(chosen), true);
assert.equal(storedRemotePreviewUrl({ ...chosen, canonical_url: 'https://openaq.medium.com/another' }), null,
  'an operator selection belongs to one article');
assert.equal(storedRemotePreviewUrl({ ...chosen, og_image_url: 'https://images.example.org/other.jpg' }), null);

const requested: string[] = [];
const success = await fetchRemotePreviewImage(initialUrl, new AbortController().signal,
  sequentialFetcher([
    new Response(null, { status: 301, headers: { Location: '/v2/resize:fit:1024/1*SzapuwhysObdfvnB2Es4rw.png' } }),
    new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'Content-Type': 'image/png' } }),
  ], requested));
assert.equal(success.response?.status, 200);
assert.equal(success.failure, null);
assert.deepEqual(requested, [initialUrl, resolvedUrl]);

const secondRedirectRequests: string[] = [];
const secondRedirect = await fetchRemotePreviewImage(initialUrl, new AbortController().signal,
  sequentialFetcher([
    new Response(null, { status: 301, headers: { Location: '/v2/resize:fit:1024/1*SzapuwhysObdfvnB2Es4rw.png' } }),
    new Response(null, { status: 302, headers: { Location: '/another-image.png' } }),
    new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'Content-Type': 'image/png' } }),
  ], secondRedirectRequests));
assert.equal(secondRedirect.response?.status, 200);
assert.equal(secondRedirect.failure, null);
assert.deepEqual(secondRedirectRequests, [
  initialUrl, resolvedUrl, 'https://cdn-images-1.medium.com/another-image.png',
]);

for (const location of [
  'https://127.0.0.1/image.png',
  'https://images.internal/image.png',
  'http://cdn-images-1.medium.com/image.png',
  'https://user:pass@cdn-images-1.medium.com/image.png',
  'https://cdn-images-1.medium.com:443/image.png',
  '//cdn-images-1.medium.com/image.png',
  'https://[invalid',
]) await redirectFailure(location);

const samePublisherRedirectRequests: string[] = [];
const samePublisherRedirect = await fetchRemotePreviewImage(bbcImageUrl, new AbortController().signal, sequentialFetcher([
    new Response(null, { status: 301, headers: { Location: '/new-image.png' } }),
    new Response(new Uint8Array([1]), { status: 200, headers: { 'Content-Type': 'image/png' } }),
  ], samePublisherRedirectRequests));
assert.equal(samePublisherRedirect.response?.status, 200);
assert.equal(samePublisherRedirect.failure, null);
assert.deepEqual(samePublisherRedirectRequests, [
  bbcImageUrl, 'https://ichef.bbci.co.uk/new-image.png',
]);

const offPublisherRedirectRequests: string[] = [];
const offPublisherRedirect = await fetchRemotePreviewImage(bbcImageUrl, new AbortController().signal, sequentialFetcher([
    new Response(null, { status: 301, headers: { Location: 'https://images.example/image.png' } }),
    new Response(new Uint8Array([1]), { status: 200, headers: { 'Content-Type': 'image/png' } }),
  ], offPublisherRedirectRequests));
assert.equal(offPublisherRedirect.response?.status, 200);
assert.deepEqual(offPublisherRedirectRequests, [bbcImageUrl, 'https://images.example/image.png']);

const directRequests: string[] = [];
const directHeaders: Headers[] = [];
const direct = await fetchRemotePreviewImage(bbcImageUrl, new AbortController().signal, sequentialFetcher([
    new Response(new Uint8Array([1]), { status: 200, headers: { 'Content-Type': 'image/png' } }),
  ], directRequests, directHeaders));
assert.equal(direct.response?.status, 200);
assert.equal(direct.failure, null);
assert.deepEqual(directRequests, [bbcImageUrl]);
assert.equal(directHeaders[0]?.get('Referer'), null,
  'publisher images must not receive a source-specific Referer');

const leicesterImageUrl = 'https://le.ac.uk/-/media/uol/images/news/runner.jpg';
const leicesterRequests: string[] = [];
const leicesterHeaders: Headers[] = [];
const leicesterFetch = await fetchRemotePreviewImage(leicesterImageUrl, new AbortController().signal, sequentialFetcher([
    new Response(new Uint8Array([1]), { status: 200, headers: { 'Content-Type': 'image/jpeg' } }),
  ], leicesterRequests, leicesterHeaders));
assert.equal(leicesterFetch.response?.status, 200);
assert.equal(leicesterFetch.failure, null);
assert.deepEqual(leicesterRequests, [leicesterImageUrl]);
assert.equal(leicesterHeaders[0]?.get('Referer'), null,
  'the ineffective Leicester-specific Referer workaround must remain removed');
console.log('Remote preview image checks passed');
