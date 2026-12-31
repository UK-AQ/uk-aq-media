import {
  BLUESKY_HANDLE, BLUESKY_POSTING_STALE_MS, BLUESKY_RECONCILIATION_REQUIRED, BLUESKY_THUMBNAIL_BYTES,
  BLUESKY_UNCONFIRMED_DISPATCH_SQL, MAX_LOCAL_IMAGE_BYTES,
  deterministicTid, fetchRemotePreviewImage,
  isBlueskyWakeup, readBoundedImageResponse, storedRemotePreviewUrl, detectedImageType, renderBlueskyPost,
  reconcileHomepageLatestSix, storeLocalImage, validateLocalImageBytes,
  reconcileBlueskyPublications, scheduleBlueskyWake, claimBlueskyWake, completeBlueskyWake,
  renewBlueskyWake,
  requirePublisherDomainAllowed,
  type Source,
} from '@uk-aq-media/core';
import { fetchArticleHeadMetadata, type ArticleHeadMetadata } from '@uk-aq-media/discovery';

type Settings = { publishing_enabled: number; activation_event_id: number | null;
  cooldown_seconds: number; default_message_template: string; last_successful_post_at: string | null };
type Publication = { id: number; article_id: number; publication_reason: string;
  attempt_count: number; record_key: string | null; created_at: string;
  remote_request_started_at: string | null; last_error_code: string | null;
  next_attempt_at: string | null; unconfirmed_dispatch_at: string | null };
type Article = { canonical_url: string; original_url: string; title: string; status?: string;
  publisher: string; og_image_url: string | null; image_policy: string; source_key: string;
  canonical_domain: string; source_image_policy: Source['image_policy'];
  source_content_fetch_policy?: Source['content_fetch_policy']; social_handle: string | null;
  social_did: string | null; id: number; revision: number;
  image_platform_provenance?: string | null;
  local_image_object_key: string | null; local_image_source_url: string | null;
  local_image_content_type: string | null; selected_image_type?: string | null;
  selected_image_object_key?: string | null; selected_image_content_type?: string | null;
  selected_image_content_sha256?: string | null };

const XRPC = 'https://bsky.social/xrpc/';
const MAX_ATTEMPTS = 5;
// The initial delivery plus the Bluesky consumer's five configured retries.
export const BLUESKY_WAKE_MAX_DELIVERIES = 6;
const XRPC_TIMEOUT_MS = 15_000;
const MAX_XRPC_JSON_BYTES = 256 * 1024;

const RECONCILIATION_PENDING = 'bluesky_reconciliation_pending';
const RECONCILING = 'bluesky_reconciling';
const RECORD_UNVERIFIED = 'bluesky_record_unverified';
const CLAIM_OWNER = "id = ? AND status = 'posting' AND last_attempted_at = ? AND attempt_count = ?";

export class PublicationError extends Error {
  constructor(readonly code: string, readonly transient = false) { super(code); }
}

export function thumbnailFetchDiagnostic(
  failure: 'timeout' | 'failed' | 'redirect' | null,
  httpStatus: number | null,
): { code: string; transient: boolean } | null {
  if (failure === 'redirect') return { code: 'thumbnail_redirect_rejected', transient: false };
  if (failure === 'timeout') return { code: 'thumbnail_timeout', transient: true };
  if (httpStatus !== null) return { code: `thumbnail_http_${httpStatus}`, transient: true };
  if (failure === 'failed') return { code: 'thumbnail_network_failed', transient: true };
  return null;
}

export function externalCardText(articleTitle: string,
  metadata?: ArticleHeadMetadata): { title: string; description: string } {
  if (metadata?.restriction) return { title: articleTitle, description: '' };
  return {
    title: metadata?.ogTitle ?? metadata?.twitterTitle ?? metadata?.htmlTitle ?? articleTitle,
    description: metadata?.ogDescription ?? metadata?.twitterDescription ??
      metadata?.htmlDescription ?? '',
  };
}

async function loadExternalCardText(db: D1Database, article: Article, log?: PublicationStage): Promise<{
  title: string; description: string;
}> {
  log?.('external_card_metadata');
  try {
    const metadata = await fetchArticleHeadMetadata(article, {
      source_key: article.source_key,
      canonical_domain: article.canonical_domain,
      image_policy: article.source_image_policy,
      content_fetch_policy: article.source_content_fetch_policy ?? 'discovery_metadata_only',
    }, url => requirePublisherDomainAllowed(db, url), { cardTextOnly: true });
    log?.('external_card_metadata_finished', { outcome: metadata.restriction ? 'restricted' : 'read' });
    return externalCardText(article.title, metadata);
  } catch {
    log?.('external_card_metadata_finished', { outcome: 'unavailable' });
    return externalCardText(article.title);
  }
}

type XrpcResult = { status: number; ok: boolean; body: unknown };
type BlueskyAuth = { accessJwt: string; did: string };
type BlueskyPost = { uri: string; cid: string; createdAt: string };
type PublicationStage = (stage: string, details?: Record<string, string | number>) => void;

export function isTransientXrpcStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

async function boundedJson(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > MAX_XRPC_JSON_BYTES) throw new Error('xrpc_response_too_large');
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_XRPC_JSON_BYTES) throw new Error('xrpc_response_too_large');
      chunks.push(value);
    }
  } finally {
    try { await reader.cancel(); } catch { /* body already completed or aborted */ }
    reader.releaseLock();
  }
  if (!length) return null;
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)) as unknown;
}

async function boundedBytes(response: Response, limit: number): Promise<ArrayBuffer> {
  if (!response.body) return new ArrayBuffer(0);
  if (Number(response.headers.get('content-length')) > limit) {
    try { await response.body.cancel(); } catch { /* best effort */ }
    throw new PublicationError('thumbnail_too_large');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) throw new PublicationError('thumbnail_too_large');
      chunks.push(value);
    }
  } finally {
    try { await reader.cancel(); } catch { /* body already completed or aborted */ }
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes.buffer;
}

export async function xrpc(path: string, init: RequestInit,
  timeoutMs = XRPC_TIMEOUT_MS, unreadableSuccessCode?: string): Promise<XrpcResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response | undefined;
  try {
    response = await fetch(`${XRPC}${path}`, { ...init, signal: controller.signal });
    return { status: response.status, ok: response.ok, body: await boundedJson(response) };
  }
  catch {
    if (response?.ok && unreadableSuccessCode) throw new PublicationError(unreadableSuccessCode);
    throw new PublicationError('bluesky_api_transient', true);
  }
  finally { clearTimeout(timeout); }
}

export async function authenticate(password: string): Promise<BlueskyAuth> {
  const response = await xrpc('com.atproto.server.createSession', { method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: BLUESKY_HANDLE, password }) });
  if (!response.ok) {
    const transient = isTransientXrpcStatus(response.status);
    throw new PublicationError(transient ? 'bluesky_api_transient' : 'bluesky_auth_failed', transient);
  }
  const body = response.body as { accessJwt?: unknown; did?: unknown; handle?: unknown } | null;
  if (!body || typeof body.accessJwt !== 'string' || typeof body.did !== 'string' ||
      typeof body.handle !== 'string') throw new PublicationError('bluesky_auth_failed');
  if (body.handle.toLowerCase() !== BLUESKY_HANDLE) {
    throw new PublicationError('bluesky_identity_mismatch');
  }
  return { accessJwt: body.accessJwt, did: body.did };
}

type BlueskyThumbnail = { bytes: ArrayBuffer; type: string };

// Images.info is free. An image is transformed only if its original dimensions
// do not approximate 16:9 or its byte length exceeds the Bluesky blob limit.
// Keep publisher bytes unchanged in D1/R2/public image caches.
async function prepareBlueskyThumbnail(env: MediaDiscoveryEnv,
  original: BlueskyThumbnail, log?: PublicationStage): Promise<BlueskyThumbnail> {
  if (!env.IMAGES) throw new PublicationError('thumbnail_transform_unavailable');
  log?.('image_inspection', { input_bytes: original.bytes.byteLength });
  const image = new Blob([original.bytes]);
  let info;
  try {
    info = await env.IMAGES.info(image.stream());
  } catch {
    throw new PublicationError('thumbnail_invalid');
  }
  // SVG metadata has only a format field; the thumbnail path accepts raster
  // dimensions only. Narrow the union before reading width and height.
  if (!('width' in info) || !('height' in info)) {
    throw new PublicationError('thumbnail_invalid');
  }
  const { width, height } = info;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
      width < 2 || height < 2) throw new PublicationError('thumbnail_invalid');
  log?.('image_inspected', { width, height });
  const ratioDeviation = Math.abs((width / height) / (16 / 9) - 1);
  if (ratioDeviation <= 0.015 && original.bytes.byteLength < BLUESKY_THUMBNAIL_BYTES) {
    return original;
  }

  // Crop without upscaling: target width/height never exceed the source.
  // Start at higher quality and only spend another transformation if needed.
  for (const pass of [
    { maximumWidth: 1200, quality: 82 },
    { maximumWidth: 900, quality: 70 },
    { maximumWidth: 720, quality: 60 },
  ]) {
    const targetWidth = Math.max(2, Math.min(pass.maximumWidth, width,
      Math.floor(height * 16 / 9)));
    const targetHeight = Math.max(1, Math.round(targetWidth * 9 / 16));
    log?.('image_transformation', { width: targetWidth, height: targetHeight, quality: pass.quality });
    try {
      const output = await env.IMAGES.input(image.stream())
        .transform({ width: targetWidth, height: targetHeight,
          fit: 'crop', gravity: 'center' })
        .output({ format: 'image/jpeg', quality: pass.quality, anim: false });
      const response = output.response();
      if (!response.ok ||
          response.headers.get('content-type')?.split(';', 1)[0]?.toLowerCase() !== 'image/jpeg') {
        await response.body?.cancel();
        throw new PublicationError('thumbnail_transform_failed');
      }
      const bytes = await boundedBytes(response, BLUESKY_THUMBNAIL_BYTES);
      if (!bytes.byteLength) throw new PublicationError('thumbnail_transform_failed');
      log?.('image_transformed', { output_bytes: bytes.byteLength });
      return { bytes, type: 'image/jpeg' };
    } catch (error) {
      if (error instanceof PublicationError && error.code === 'thumbnail_too_large') continue;
      if (error instanceof PublicationError) throw error;
      throw new PublicationError('thumbnail_transform_failed');
    }
  }
  throw new PublicationError('thumbnail_too_large');
}

export async function loadThumbnail(env: MediaDiscoveryEnv,
  article: Omit<Article, 'original_url'>, log?: PublicationStage): Promise<BlueskyThumbnail> {
  if (article.selected_image_type) {
    if (article.selected_image_type !== 'publisher_upload' ||
        article.image_policy !== 'local_copy_permitted' || article.source_image_policy !== 'local_copy_permitted' ||
        !article.selected_image_object_key || !article.selected_image_content_type) {
      throw new PublicationError('thumbnail_missing');
    }
    const object = await env.MEDIA_IMAGES.get(article.selected_image_object_key);
    if (!object) throw new PublicationError('thumbnail_missing');
    if (object.size > MAX_LOCAL_IMAGE_BYTES) throw new PublicationError('thumbnail_too_large');
    let image;
    try { image = await validateLocalImageBytes(new Uint8Array(await object.arrayBuffer()), article.selected_image_content_type); }
    catch { throw new PublicationError('thumbnail_invalid'); }
    if (image.contentSha256 !== article.selected_image_content_sha256) throw new PublicationError('thumbnail_invalid');
    return prepareBlueskyThumbnail(env, { bytes: image.bytes.buffer as ArrayBuffer, type: image.contentType }, log);
  }
  if (!article.og_image_url) throw new PublicationError('thumbnail_missing');
  const remotePreview = article.image_policy === 'remote_preview' &&
    article.source_image_policy === 'remote_preview';
  const localCopy = article.image_policy === 'local_copy_permitted' &&
    article.source_image_policy === 'local_copy_permitted';
  if (!remotePreview && !localCopy) throw new PublicationError('thumbnail_missing');
  if (!storedRemotePreviewUrl(article)) throw new PublicationError('thumbnail_invalid');
  if (localCopy && article.local_image_object_key &&
      article.local_image_source_url === article.og_image_url && article.local_image_content_type) {
    log?.('thumbnail_retrieval', { source: 'storage' });
    const object = await env.MEDIA_IMAGES.get(article.local_image_object_key);
    if (object) {
      try {
        const validated = await validateLocalImageBytes(
          new Uint8Array(await object.arrayBuffer()), article.local_image_content_type);
        return prepareBlueskyThumbnail(env, {
          bytes: validated.bytes.buffer as ArrayBuffer, type: validated.contentType,
        }, log);
      } catch (error) {
        if (error instanceof PublicationError) throw error;
        throw new PublicationError('thumbnail_invalid');
      }
    }
  }
  log?.('thumbnail_retrieval', { source: 'publisher' });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const fetched = await fetchRemotePreviewImage(article.og_image_url, controller.signal, fetch,
      url => requirePublisherDomainAllowed(env.MEDIA_DB, url));
    const diagnostic = thumbnailFetchDiagnostic(fetched.failure,
      fetched.response && !fetched.response.ok ? fetched.response.status
        : fetched.failure === 'failed' ? fetched.upstreamStatus ?? null : null);
    if (diagnostic) {
      if (fetched.failure === 'redirect') log?.('thumbnail_redirect_rejected', { reason: fetched.reasonCode ?? 'redirect_rejected' });
      else if (fetched.failure !== null && fetched.reasonCode) log?.('thumbnail_fetch_failure', {
        reason: fetched.reasonCode,
        ...(fetched.upstreamStatus !== undefined ? { upstream_status: fetched.upstreamStatus } : {}),
      });
      await fetched.response?.body?.cancel();
      throw new PublicationError(diagnostic.code, diagnostic.transient);
    }
    if (!fetched.response) throw new PublicationError('thumbnail_network_failed', true);
    if (remotePreview) {
      const type = fetched.response.headers.get('content-type')?.split(';', 1)[0]?.toLowerCase() ?? '';
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) {
        await fetched.response.body?.cancel();
        throw new PublicationError('thumbnail_invalid');
      }
      const bytes = await boundedBytes(fetched.response, MAX_LOCAL_IMAGE_BYTES);
      if (detectedImageType(new Uint8Array(bytes)) !== type) throw new PublicationError('thumbnail_invalid');
      return prepareBlueskyThumbnail(env, { bytes, type }, log);
    }
    let validated;
    try {
      const bytes = await readBoundedImageResponse(fetched.response);
      validated = await validateLocalImageBytes(bytes,
        fetched.response.headers.get('content-type'));
      await storeLocalImage(env.MEDIA_DB, env.MEDIA_IMAGES, {
        articleId: article.id, articleRevision: article.revision,
        sourceImageUrl: article.og_image_url,
        articleImagePolicy: article.image_policy,
        sourceImagePolicy: article.source_image_policy,
        image: validated, acquisitionMethod: 'publisher_fetch',
      });
      article.revision += 1; // storeLocalImage committed this exact capture revision.
      await reconcileHomepageLatestSix(env.MEDIA_DB);
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (code === 'image_too_large') throw new PublicationError('thumbnail_too_large');
      if (code === 'local_image_stale_write') throw new PublicationError('publication_state_conflict');
      throw new PublicationError('thumbnail_invalid');
    }
    return prepareBlueskyThumbnail(env, {
      bytes: validated.bytes.buffer as ArrayBuffer, type: validated.contentType,
    }, log);
  } catch (error) {
    if (controller.signal.aborted) throw new PublicationError('thumbnail_timeout', true);
    if (error instanceof PublicationError) throw error;
    throw new PublicationError('thumbnail_network_failed', true);
  } finally {
    clearTimeout(timeout);
  }
}

async function uploadBlob(auth: { accessJwt: string }, thumbnail: { bytes: ArrayBuffer; type: string }) {
  const response = await xrpc('com.atproto.repo.uploadBlob', { method: 'POST',
    headers: { Authorization: `Bearer ${auth.accessJwt}`, 'Content-Type': thumbnail.type },
    body: thumbnail.bytes });
  if (!response.ok) {
    const transient = isTransientXrpcStatus(response.status);
    throw new PublicationError(transient ? 'bluesky_api_transient' : 'bluesky_post_rejected', transient);
  }
  const body = response.body as { blob?: unknown } | null;
  if (!body?.blob) throw new PublicationError('bluesky_post_rejected');
  return body.blob;
}

function postReference(auth: BlueskyAuth, rkey: string, body: unknown): Pick<BlueskyPost, 'uri' | 'cid'> | null {
  const expectedUri = `at://${auth.did}/app.bsky.feed.post/${rkey}`;
  const value = body as { uri?: unknown; cid?: unknown } | null;
  if (!value || value.uri !== expectedUri || typeof value.cid !== 'string' ||
      !value.cid || value.cid.length > 200) return null;
  return { uri: value.uri, cid: value.cid };
}

async function readPost(auth: BlueskyAuth, rkey: string, canonicalUrl: string): Promise<BlueskyPost | null> {
  const query = new URLSearchParams({ repo: auth.did, collection: 'app.bsky.feed.post', rkey });
  const response = await xrpc(`com.atproto.repo.getRecord?${query}`, {
    headers: { Authorization: `Bearer ${auth.accessJwt}` },
  }, XRPC_TIMEOUT_MS, RECORD_UNVERIFIED);
  const body = response.body as { value?: unknown; error?: unknown } | null;
  if (!response.ok) {
    if ((response.status === 400 || response.status === 404) && body?.error === 'RecordNotFound') return null;
    throw new PublicationError('bluesky_api_transient', true);
  }
  const reference = postReference(auth, rkey, body);
  const value = body?.value as { $type?: unknown; text?: unknown; createdAt?: unknown;
    embed?: { $type?: unknown; external?: { uri?: unknown; title?: unknown; description?: unknown } } } | null;
  const external = value?.embed?.external;
  // The occupied key is safe to adopt only when the original external card identifies this article.
  if (!reference || value?.$type !== 'app.bsky.feed.post' || typeof value.text !== 'string' ||
      typeof value.createdAt !== 'string' || Number.isNaN(Date.parse(value.createdAt)) ||
      value.embed?.$type !== 'app.bsky.embed.external' || external?.uri !== canonicalUrl ||
      typeof external.title !== 'string' || typeof external.description !== 'string') {
    throw new PublicationError(RECORD_UNVERIFIED);
  }
  return { ...reference, createdAt: new Date(value.createdAt).toISOString() };
}

async function createOrReadPost(auth: BlueskyAuth, rkey: string,
  record: Record<string, unknown>, canonicalUrl: string, log?: PublicationStage): Promise<BlueskyPost> {
  const response = await xrpc('com.atproto.repo.createRecord', { method: 'POST',
    headers: { Authorization: `Bearer ${auth.accessJwt}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ repo: auth.did, collection: 'app.bsky.feed.post', rkey, record }) });
  if (response.ok) {
    const createdAt = record.createdAt;
    if (typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt))) {
      throw new PublicationError('publication_state_conflict');
    }
    const reference = postReference(auth, rkey, response.body);
    if (!reference) throw new PublicationError('bluesky_api_transient', true);
    return { ...reference, createdAt: new Date(createdAt).toISOString() };
  }
  if (isTransientXrpcStatus(response.status)) {
    throw new PublicationError('bluesky_api_transient', true);
  }
  // A retry after the remote write/D1 crash window receives an existing-record
  // conflict. Read that exact deterministic record before declaring success.
  if (response.status === 400 || response.status === 409) {
    log?.('remote_record_reconciliation');
    const existing = await readPost(auth, rkey, canonicalUrl);
    if (existing) return existing;
    throw new PublicationError('publication_state_conflict');
  }
  throw new PublicationError('bluesky_post_rejected');
}

async function recoverExpiredPublications(db: D1Database, now: number): Promise<void> {
  const result = await db.prepare(`UPDATE media_bluesky_publications SET
    status = CASE WHEN last_error_code = ? THEN 'blocked'
      WHEN attempt_count >= ? AND remote_request_started_at IS NULL THEN 'failed'
      ELSE 'queued' END,
    last_error_code = CASE WHEN last_error_code = ? THEN ?
      WHEN attempt_count >= ? AND remote_request_started_at IS NOT NULL THEN ?
      WHEN attempt_count >= ? THEN 'bluesky_abandoned_attempts_exhausted'
      ELSE 'bluesky_claim_abandoned' END,
    next_attempt_at = NULL, updated_at = ?
    WHERE status = 'posting' AND (last_attempted_at IS NULL OR last_attempted_at <= ?)
    RETURNING id, status, attempt_count, last_error_code`).bind(RECONCILING, MAX_ATTEMPTS,
    RECONCILING, BLUESKY_RECONCILIATION_REQUIRED, MAX_ATTEMPTS, RECONCILIATION_PENDING, MAX_ATTEMPTS,
    new Date(now).toISOString(), new Date(now - BLUESKY_POSTING_STALE_MS).toISOString())
    .all<{ id: number; status: string; attempt_count: number; last_error_code: string }>();
  for (const row of result.results) {
    console.info(JSON.stringify({ event: 'bluesky_publication', stage: 'claim_recovered',
      publication_id: row.id, status: row.status, attempt_count: row.attempt_count,
      error_code: row.last_error_code }));
  }
}

async function fail(db: D1Database, publication: Publication, claim: {
  attemptedAt: string; attemptCount: number; reconcileOnly: boolean; remotePossible: boolean;
}, error: PublicationError, stage: PublicationStage): Promise<void> {
  const { attemptedAt, attemptCount, reconcileOnly, remotePossible } = claim;
  // Raised only before createRecord, and only after any possible earlier dispatch
  // was read back as RecordNotFound, so nothing remains to reconcile.
  const withdrawn = error.code === 'article_not_approved';
  const requiresReconciliation = !withdrawn &&
    (error.code === RECORD_UNVERIFIED || (remotePossible && reconcileOnly));
  const waiting = !remotePossible && publication.publication_reason === 'auto_approved' &&
    error.code === 'thumbnail_missing';
  const retry = !reconcileOnly && error.transient && attemptCount < MAX_ATTEMPTS;
  const finalReadPending = !withdrawn && !requiresReconciliation && remotePossible && !retry;
  let status = error.transient || error.code === 'bluesky_attempts_exhausted' ? 'failed' : 'blocked';
  let code = error.code;
  if (requiresReconciliation) {
    status = 'blocked';
    code = BLUESKY_RECONCILIATION_REQUIRED;
  } else if (waiting) code = 'thumbnail_pending';
  else if (finalReadPending) code = RECONCILIATION_PENDING;
  if (retry || finalReadPending) status = 'queued';
  const now = Date.now();
  const nextAttemptAt = retry
    ? new Date(now + 30_000 * 2 ** (attemptCount - 1)).toISOString() : null;
  stage('database_finalizing', { status, error_code: code });
  const update = await db.prepare(`UPDATE media_bluesky_publications
    SET status = ?, attempt_count = attempt_count - ?, last_error_code = ?,
      next_attempt_at = ?, updated_at = ? WHERE ${CLAIM_OWNER}`)
    .bind(status, Number(waiting), code, nextAttemptAt, new Date(now).toISOString(),
      publication.id, attemptedAt, attemptCount).run();
  stage('database_finalized', { status: update.meta.changes ? status : 'claim_lost',
    error_code: code, cause_code: error.code,
    ...(update.meta.changes ? { stored_attempt_count: attemptCount - Number(waiting) } : {}) });
}

export async function reconcileBlueskyQueue(env: MediaDiscoveryEnv): Promise<void> {
  await reconcileBlueskyPublications(env.MEDIA_DB, env.MEDIA_BLUESKY_QUEUE);
}

export async function scheduleNextBacklogWake(env: MediaDiscoveryEnv,
  settings: Settings): Promise<boolean> {
  return scheduleBlueskyWake(env.MEDIA_DB, env.MEDIA_BLUESKY_QUEUE, settings);
}

export async function consumeBluesky(message: Message<unknown>, env: MediaDiscoveryEnv): Promise<void> {
  if (!isBlueskyWakeup(message.body)) { message.ack(); return; }
  // The scheduling slot is the authority even for a redelivered wake. Keep a
  // wake alive until an interrupted processing lease can be recovered.
  const wake = await claimBlueskyWake(env.MEDIA_DB);
  if (!wake) { message.ack(); return; }
  const wakeGeneration = wake.generation;
  if ('retryAt' in wake) {
    const delaySeconds = Math.max(1, Math.ceil((Date.parse(wake.retryAt) - Date.now()) / 1000));
    if (message.attempts >= BLUESKY_WAKE_MAX_DELIVERIES) {
      try {
        if (await renewBlueskyWake(env.MEDIA_DB, env.MEDIA_BLUESKY_QUEUE, wake, delaySeconds)) {
          console.warn(JSON.stringify({ event: 'bluesky_wakeup_renewed',
            generation: wakeGeneration, delay_seconds: delaySeconds }));
        }
      } catch {
        console.error(JSON.stringify({ event: 'bluesky_wakeup_failed',
          generation: wakeGeneration, stage: 'renewal' }));
      }
      message.ack();
      return;
    }
    console.info(JSON.stringify({ event: 'bluesky_wakeup_deferred',
      generation: wakeGeneration, delay_seconds: delaySeconds }));
    message.retry({ delaySeconds });
    return;
  }
  if (wake.recovered) console.warn(JSON.stringify({ event: 'bluesky_wakeup_recovered',
    generation: wakeGeneration }));
  const settings = await env.MEDIA_DB.prepare('SELECT * FROM media_bluesky_settings WHERE id = 1')
    .first<Settings>();
  if (!settings || settings.activation_event_id === null || !settings.publishing_enabled) {
    await completeBlueskyWake(env.MEDIA_DB, wakeGeneration);
    message.ack(); return;
  }
  const settle = async (wakeSettings: Settings): Promise<void> => {
    await completeBlueskyWake(env.MEDIA_DB, wakeGeneration);
    // A Queue outage after the publication commits must not retry the remote
    // post with a new key. The scheduler safely recovers later from D1.
    try { await scheduleNextBacklogWake(env, wakeSettings); }
    catch { console.error(JSON.stringify({ event: 'bluesky_wakeup_failed',
      generation: wakeGeneration })); }
    message.ack();
  };
  const now = Date.now();
  if (settings.last_successful_post_at) {
    const remaining = Math.ceil((Date.parse(settings.last_successful_post_at) +
      settings.cooldown_seconds * 1000 - now) / 1000);
    if (remaining > 0) {
      await settle(settings);
      return;
    }
  }
  // Recover claims older than ten minutes. Any claim still posting is a global
  // barrier: do not let later queued work bypass its remote reconciliation.
  await recoverExpiredPublications(env.MEDIA_DB, now);
  const livePosting = await env.MEDIA_DB.prepare(`SELECT id FROM media_bluesky_publications
    WHERE status = 'posting' ORDER BY last_attempted_at, id LIMIT 1`).first();
  if (livePosting) {
    await settle(settings);
    return;
  }
  const publication = await env.MEDIA_DB.prepare(`SELECT id, article_id, publication_reason,
    attempt_count, record_key, created_at, remote_request_started_at, last_error_code, next_attempt_at,
    (${BLUESKY_UNCONFIRMED_DISPATCH_SQL}) AS unconfirmed_dispatch_at
    FROM media_bluesky_publications
    WHERE status = 'queued' AND (remote_request_started_at IS NOT NULL
      OR next_attempt_at IS NULL OR next_attempt_at <= ?)
    ORDER BY CASE WHEN remote_request_started_at IS NOT NULL THEN 0 ELSE 1 END, id LIMIT 1`)
    .bind(new Date(now).toISOString()).first<Publication>();
  if (!publication || (publication.next_attempt_at && Date.parse(publication.next_attempt_at) > now) ||
      (publication.unconfirmed_dispatch_at && Date.parse(publication.unconfirmed_dispatch_at) +
        settings.cooldown_seconds * 1000 > now)) {
    await settle(settings);
    return;
  }
  const recordKey = publication.record_key ?? deterministicTid(publication.created_at, publication.id);
  const reconcileOnly = publication.last_error_code === RECONCILIATION_PENDING ||
    publication.attempt_count >= MAX_ATTEMPTS;
  const claim = { attemptedAt: new Date(Date.now()).toISOString(),
    attemptCount: publication.attempt_count + Number(!reconcileOnly), reconcileOnly,
    remotePossible: publication.remote_request_started_at !== null };
  // Debit before any remote work. A read-only claim uses its own durable marker
  // so its expiry cannot start another final reconciliation pass.
  const claimed = await env.MEDIA_DB.prepare(`UPDATE media_bluesky_publications
    SET status = 'posting', record_key = ?, attempt_count = ?, last_error_code = ?,
      next_attempt_at = NULL, last_attempted_at = ?, updated_at = ?
    WHERE id = ? AND status = 'queued' AND attempt_count = ?
      AND EXISTS (SELECT 1 FROM media_bluesky_wakeup_schedule
        WHERE id = 1 AND state = 'processing' AND generation = ? AND lease_expires_at > ?)
      AND NOT EXISTS (SELECT 1 FROM media_bluesky_publications WHERE status = 'posting')`)
    .bind(recordKey, claim.attemptCount, reconcileOnly && claim.remotePossible ? RECONCILING : null, claim.attemptedAt,
      claim.attemptedAt, publication.id, publication.attempt_count, wakeGeneration, claim.attemptedAt).run();
  if (!claimed.meta.changes) {
    await settle(settings);
    return;
  }
  const stage: PublicationStage = (name, details) => console.info(JSON.stringify({
    event: 'bluesky_publication', stage: name, publication_id: publication.id,
    attempt_count: claim.attemptCount, ...details,
  }));
  stage('claim_acquired', { mode: reconcileOnly ? 'reconciliation_only' : 'publication' });
  let wakeSettings = settings;
  try {
    const article = await env.MEDIA_DB.prepare(`SELECT a.id, a.revision, a.status, a.canonical_url, a.original_url, a.title,
      a.publisher, a.og_image_url, a.image_platform_provenance, a.image_policy, a.source_key, s.canonical_domain,
      s.image_policy AS source_image_policy, s.content_fetch_policy AS source_content_fetch_policy,
      social.handle AS social_handle,
      social.account_did AS social_did, li.object_key AS local_image_object_key,
      li.source_image_url AS local_image_source_url,
      li.content_type AS local_image_content_type,
      selected.selection_type AS selected_image_type, selected.object_key AS selected_image_object_key,
      selected.content_type AS selected_image_content_type, selected.content_sha256 AS selected_image_content_sha256
      FROM media_articles a
      JOIN media_sources s ON s.source_key = a.source_key
      LEFT JOIN media_article_local_images li ON li.article_id = a.id
      LEFT JOIN media_article_current_image_selections selected ON selected.article_id=a.id
      LEFT JOIN media_source_social_accounts social ON social.source_key = a.source_key
        AND social.platform = 'bluesky' AND social.mention_enabled = 1
      WHERE a.id = ?`).bind(publication.article_id).first<Article>();
    if (!article?.canonical_url) {
      throw new PublicationError(claim.remotePossible ? RECORD_UNVERIFIED : 'publication_state_conflict');
    }
    const canonicalUrl = article.canonical_url;
    let auth: Awaited<ReturnType<typeof authenticate>> | undefined;
    let result: BlueskyPost | null = null;
    if (claim.remotePossible) {
      stage('authenticating');
      auth = await authenticate(env.UK_AQ_MEDIA_BLUESKY_APP_PSWD);
      stage('remote_record_reconciliation');
      result = await readPost(auth, recordKey, canonicalUrl);
      stage('remote_record_reconciled', { record_found: Number(result !== null) });
    }
    // A verified existing post is recorded whatever the editorial status now is.
    // Otherwise nothing further may be done for a withdrawn article.
    if (!result && article.status !== 'approved') throw new PublicationError('article_not_approved');
    if (reconcileOnly && !result) {
      throw new PublicationError(claim.remotePossible ? 'bluesky_record_not_found' : 'bluesky_attempts_exhausted');
    }
    if (!result) {
      if (!await env.MEDIA_DB.prepare('SELECT 1 FROM media_bluesky_thumbnail_eligible_articles WHERE article_id=?').bind(article.id).first()) throw new PublicationError('thumbnail_missing');
      stage('post_text_rendering');
      const rendered = renderBlueskyPost({ title: article.title,
        publisher: article.publisher, template: settings.default_message_template,
        publisherMention: article.social_handle && article.social_did
          ? { handle: article.social_handle, did: article.social_did } : null });
      const thumbnail = await loadThumbnail(env, article, stage);
      const cardText = await loadExternalCardText(env.MEDIA_DB, article, stage);
      if (!auth) {
        stage('authenticating');
        auth = await authenticate(env.UK_AQ_MEDIA_BLUESKY_APP_PSWD);
      }
      stage('blob_uploading');
      const blob = await uploadBlob(auth, thumbnail);
      // Record dispatch intent only while the claim, settings, article approval and
      // thumbnail permission still hold.
      stage('remote_record_fencing');
      const dispatchAt = Date.now();
      const recordCreatedAt = new Date(dispatchAt).toISOString();
      const started = await env.MEDIA_DB.prepare(`UPDATE media_bluesky_publications
        SET remote_request_started_at = ? WHERE ${CLAIM_OWNER}
          AND EXISTS (SELECT 1 FROM media_bluesky_wakeup_schedule
            WHERE id = 1 AND state = 'processing' AND generation = ? AND lease_expires_at > ?)
          AND EXISTS (SELECT 1 FROM media_bluesky_settings
            WHERE id = 1 AND publishing_enabled = 1 AND activation_event_id IS NOT NULL)
          AND EXISTS (SELECT 1 FROM media_articles a
            JOIN media_bluesky_thumbnail_eligible_articles ready ON ready.article_id = a.id
            WHERE a.id = ? AND a.status = 'approved' AND a.canonical_url = ?
              AND a.og_image_url IS ? AND a.image_policy = ?
              AND (SELECT selection_type FROM media_article_image_selections WHERE article_id=a.id) IS ?
              AND (SELECT content_sha256 FROM media_article_image_selections WHERE article_id=a.id) IS ?
              AND a.revision = ?)`)
        .bind(recordCreatedAt, publication.id, claim.attemptedAt, claim.attemptCount,
          wakeGeneration, new Date(dispatchAt + XRPC_TIMEOUT_MS).toISOString(),
          article.id, canonicalUrl, article.og_image_url, article.image_policy, article.selected_image_type ?? null,
          article.selected_image_content_sha256 ?? null, article.revision).run();
      if (!started.meta.changes) {
        // Checked first: the eligibility view ignores editorial status.
        const current = await env.MEDIA_DB.prepare('SELECT status FROM media_articles WHERE id = ?')
          .bind(article.id).first<{ status: string }>();
        if (current && current.status !== 'approved') throw new PublicationError('article_not_approved');
        const stillEligible = await env.MEDIA_DB.prepare(`SELECT a.id FROM media_articles a
          JOIN media_bluesky_thumbnail_eligible_articles ready ON ready.article_id = a.id
          WHERE a.id = ? AND a.og_image_url IS ? AND a.image_policy = ?`)
          .bind(article.id, article.og_image_url, article.image_policy).first();
        if (!stillEligible) throw new PublicationError('thumbnail_missing');
        throw new PublicationError('bluesky_claim_lost', true);
      }
      claim.remotePossible = true;
      stage('remote_record_creating');
      result = await createOrReadPost(auth, recordKey, {
        $type: 'app.bsky.feed.post', text: rendered.text, facets: rendered.facets,
        langs: ['en-GB'], createdAt: recordCreatedAt,
        embed: { $type: 'app.bsky.embed.external', external: {
          uri: canonicalUrl, title: cardText.title,
          description: cardText.description, thumb: blob,
        } },
      }, canonicalUrl, stage);
    }
    const postedAt = result.createdAt;
    const reconciledAt = new Date().toISOString();
    stage('database_finalizing', { status: 'posted' });
    const [publicationUpdate] = await env.MEDIA_DB.batch([
      env.MEDIA_DB.prepare(`UPDATE media_bluesky_publications SET status = 'posted',
        post_uri = ?, post_cid = ?, last_error_code = NULL,
        next_attempt_at = NULL, posted_at = ?, updated_at = ?
        WHERE ${CLAIM_OWNER} AND EXISTS (SELECT 1 FROM media_articles WHERE id = ? AND canonical_url = ?)`)
        .bind(result.uri, result.cid, postedAt, reconciledAt,
          publication.id, claim.attemptedAt, claim.attemptCount, article.id, canonicalUrl),
      env.MEDIA_DB.prepare(`UPDATE media_bluesky_settings SET last_successful_post_at = CASE
          WHEN last_successful_post_at IS NULL OR last_successful_post_at < ? THEN ?
          ELSE last_successful_post_at END,
        updated_at = ? WHERE id = 1 AND EXISTS (
          SELECT 1 FROM media_bluesky_publications
          WHERE id = ? AND status = 'posted' AND posted_at = ? AND updated_at = ?
            AND last_attempted_at = ? AND attempt_count = ?
        )`).bind(postedAt, postedAt, reconciledAt, publication.id, postedAt, reconciledAt,
          claim.attemptedAt, claim.attemptCount),
    ]);
    if (!publicationUpdate?.meta.changes) throw new PublicationError('publication_state_conflict');
    const priorSuccessful = settings.last_successful_post_at
      && Date.parse(settings.last_successful_post_at) > Date.parse(postedAt)
      ? settings.last_successful_post_at : postedAt;
    wakeSettings = { ...settings, last_successful_post_at: priorSuccessful };
    stage('database_finalized', { status: 'posted' });
  } catch (caught) {
    const error = caught instanceof PublicationError ? caught
      : caught instanceof Error && /^(post_text_too_long|message_template_)/.test(caught.message)
        ? new PublicationError('post_text_too_long') : new PublicationError('bluesky_api_transient', true);
    await fail(env.MEDIA_DB, publication, claim, error, stage);
  }
  await settle(wakeSettings);
}
