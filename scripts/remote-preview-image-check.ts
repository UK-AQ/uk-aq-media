import assert from 'node:assert/strict';
import {
  fetchRemotePreviewImage, remotePreviewUrl, type PublisherDomainIdentity,
} from '@uk-aq-media/core';

const openaq: PublisherDomainIdentity = {
  source_key: 'openaq', canonical_domain: 'openaq.medium.com',
};
const bbc: PublisherDomainIdentity = {
  source_key: 'bbc-news', canonical_domain: 'bbc.co.uk',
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
const leicester: PublisherDomainIdentity = {
  source_key: 'discovered-publisher-leicester',
  canonical_domain: 'le.ac.uk',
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
  const result = await fetchRemotePreviewImage(initialUrl, openaq, new AbortController().signal,
    sequentialFetcher([redirectResponse(location)], requested));
  assert.equal(result.response, null);
  assert.equal(result.failure, 'redirect', location);
  assert.deepEqual(requested, [initialUrl]);
}

assert.equal(remotePreviewUrl(initialUrl, openaq), initialUrl);
const cna = { source_key: 'manual-cna', canonical_domain: 'channelnewsasia.com' };
const cnaImage = 'https://dam.mediacorp.sg/image/upload/s--4PZhsJkb--/c_crop,h_900,w_1600,x_0,y_127/c_fill,g_auto,h_676,w_1200/fl_relative,g_south_east,l_mediacorp:cna:watermark:2023-11:afp_watermark_14112023,w_0.1/f_auto,q_auto/v1/mediacorp/cna/image/2025/01/31/000_36wt237.jpg?itok=uN5QoZ3c';
assert.equal(remotePreviewUrl(cnaImage, cna), cnaImage);
assert.equal(remotePreviewUrl(cnaImage, unrelatedDynamicSource), null);
for (const rejected of [
  cnaImage.replace('dam.mediacorp.sg', 'media.dam.mediacorp.sg'),
  cnaImage.replace('dam.mediacorp.sg', 'dam.mediacorp.sg:443'),
  cnaImage.replace('/image/upload/', '/video/upload/'),
  cnaImage.replace('/mediacorp/cna/image/', '/mediacorp/other/image/'),
  cnaImage.replace(/\/2025\/.*$/, '/'),
  cnaImage.replace('/mediacorp/cna/', '/mediacorp%2fcna/'),
  cnaImage.replace('/2025/', '/%2e%2e/image/2025/'),
]) assert.equal(remotePreviewUrl(rejected, cna), null, rejected);
const cnaInitial = 'https://www.channelnewsasia.com/photo.jpg';
const cnaRequests: string[] = [];
const cnaRedirect = await fetchRemotePreviewImage(cnaInitial, cna, new AbortController().signal,
  sequentialFetcher([redirectResponse(cnaImage.replace('/v1/', '/v1/temp/%2e%2e/'))], cnaRequests));
assert.equal(cnaRedirect.failure, 'redirect');
assert.deepEqual(cnaRequests, [cnaInitial]);
assert.equal(remotePreviewUrl(resolvedUrl, openaq), resolvedUrl);
assert.equal(remotePreviewUrl(cambridgeImageUrl, cambridgeNews), cambridgeImageUrl);
assert.equal(remotePreviewUrl(
  'https://s40026.pcdn.co/wp-content/uploads/article-1200x875.jpeg.webp', cleanAirFund),
'https://s40026.pcdn.co/wp-content/uploads/article-1200x875.jpeg.webp');
assert.equal(remotePreviewUrl(cambridgeImageUrl, unrelatedDynamicSource), null);
const uk100Image = 'https://cdn.prod.website-files.com/695fd77a8911373012667194/article.png';
for (const source_key of ['uk100', 'manual-54fe264e4b18', 'discovered-publisher-uk100']) {
  const uk100 = { source_key, canonical_domain: 'uk100.org' };
  assert.equal(remotePreviewUrl(uk100Image, uk100), uk100Image);
  assert.equal(remotePreviewUrl(uk100Image.replace('695fd77a8911373012667194', 'other-tenant'), uk100), null);
}
assert.equal(remotePreviewUrl(uk100Image, unrelatedDynamicSource), null);
for (const rejected of [
  'http://i2-prod.liverpoolecho.co.uk/article/example.jpg',
  'https://user:pass@i2-prod.liverpoolecho.co.uk/article/example.jpg',
  'https://i2-prod.liverpoolecho.co.uk:443/article/example.jpg',
  'https://i2-prod.liverpoolecho.co.uk.attacker.example/article/example.jpg',
  'https://i3-prod.liverpoolecho.co.uk/article/example.jpg',
]) assert.equal(remotePreviewUrl(rejected, cambridgeNews), null, rejected);
const requested: string[] = [];
const success = await fetchRemotePreviewImage(initialUrl, openaq, new AbortController().signal,
  sequentialFetcher([
    new Response(null, { status: 301, headers: { Location: '/v2/resize:fit:1024/1*SzapuwhysObdfvnB2Es4rw.png' } }),
    new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'Content-Type': 'image/png' } }),
  ], requested));
assert.equal(success.response?.status, 200);
assert.equal(success.failure, null);
assert.deepEqual(requested, [initialUrl, resolvedUrl]);

const secondRedirectRequests: string[] = [];
const secondRedirect = await fetchRemotePreviewImage(initialUrl, openaq, new AbortController().signal,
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
  'https://cdn-images-2.medium.com/image.png',
  'http://cdn-images-1.medium.com/image.png',
  'https://user:pass@cdn-images-1.medium.com/image.png',
  'https://cdn-images-1.medium.com:443/image.png',
  '//cdn-images-1.medium.com/image.png',
  'https://[invalid',
]) await redirectFailure(location);

const samePublisherRedirectRequests: string[] = [];
const samePublisherRedirect = await fetchRemotePreviewImage(bbcImageUrl, bbc,
  new AbortController().signal, sequentialFetcher([
    new Response(null, { status: 301, headers: { Location: '/new-image.png' } }),
    new Response(new Uint8Array([1]), { status: 200, headers: { 'Content-Type': 'image/png' } }),
  ], samePublisherRedirectRequests));
assert.equal(samePublisherRedirect.response?.status, 200);
assert.equal(samePublisherRedirect.failure, null);
assert.deepEqual(samePublisherRedirectRequests, [
  bbcImageUrl, 'https://ichef.bbci.co.uk/new-image.png',
]);

const offPublisherRedirectRequests: string[] = [];
const offPublisherRedirect = await fetchRemotePreviewImage(bbcImageUrl, bbc,
  new AbortController().signal, sequentialFetcher([
    new Response(null, { status: 301, headers: { Location: 'https://images.example/image.png' } }),
  ], offPublisherRedirectRequests));
assert.equal(offPublisherRedirect.response, null);
assert.equal(offPublisherRedirect.failure, 'redirect');
assert.deepEqual(offPublisherRedirectRequests, [bbcImageUrl]);

const directRequests: string[] = [];
const directHeaders: Headers[] = [];
const direct = await fetchRemotePreviewImage(bbcImageUrl, bbc,
  new AbortController().signal, sequentialFetcher([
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
const leicesterFetch = await fetchRemotePreviewImage(leicesterImageUrl, leicester,
  new AbortController().signal, sequentialFetcher([
    new Response(new Uint8Array([1]), { status: 200, headers: { 'Content-Type': 'image/jpeg' } }),
  ], leicesterRequests, leicesterHeaders));
assert.equal(leicesterFetch.response?.status, 200);
assert.equal(leicesterFetch.failure, null);
assert.deepEqual(leicesterRequests, [leicesterImageUrl]);
assert.equal(leicesterHeaders[0]?.get('Referer'), null,
  'the ineffective Leicester-specific Referer workaround must remain removed');
console.log('Remote preview image checks passed');
