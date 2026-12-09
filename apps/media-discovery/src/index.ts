import {
  schedulePublisherAdmission, recheckPublisherAdmission, enrichPersistedArticle, scheduleArticleMetadata, processReviewEvidence, scheduleReviewEvidence, DiscoveryMessageSchema, displayTitleNeuronRates, recordQueueFailure, runSourceScan,
  CAWS_INDEX_ROUTE_KEY, CLEAN_AIR_FUND_INDEX_ROUTE_KEY, CLEAN_AIR_FUND_RESOURCES_ROUTE_KEY,
  configuredCawsIndex, configuredCleanAirFundIndex, configuredCleanAirFundResources,
  configuredDsawspIndex,
  configuredGlobalActionPlanIndex, GLOBAL_ACTION_PLAN_INDEX_ROUTE_KEY, GLOBAL_ACTION_PLAN_SOURCE_KEY,
  configuredFamiliesForCleanAirIndex, FAMILIES_FOR_CLEAN_AIR_INDEX_ROUTE_KEY,
  FAMILIES_FOR_CLEAN_AIR_SOURCE_KEY,
  configuredNcasRouteKeys, configuredPublisherRssRouteKeys, DSAWSP_INDEX_ROUTE_KEY,
  configuredNewsIndexRoute, NEWS_INDEX_SOURCE_KEYS,
  claimOpenAqPollSlot, openAqPollPhase, openAqPollSlot, openAqPollWindowIsOpen,
  OPENAQ_ROUTE_KEY, OPENAQ_SOURCE_KEY,
  scheduledGuardianRouteKeys,
  publisherRssCooldowns, publisherRssDeliveryGate, ScanError,
  type DiscoveryMessage, type DisplayTitleAiRuntime,
} from '@uk-aq-media/discovery';
import { wakeNewsEmailOutbox, json, loadAuthorRules, loadSource, secretMatches,
  indexSyndicationHashes, SYNDICATION_INDEX_BATCH, z } from '@uk-aq-media/core';
import {
  completeGdeltFile, failGdeltRun, finishGdeltRun, ingestGdeltChunk,
  startGdeltFile, startGdeltRun,
} from '@uk-aq-media/gdelt/ingest';
import { GDELT_MAX_INGEST_BODY_BYTES } from '@uk-aq-media/gdelt';
import { consumeBluesky, reconcileBlueskyQueue } from './bluesky';
import { consumeFacebook, reconcileFacebookQueue } from './facebook';
import { consumeThreads, reconcileThreadsQueue } from './threads';

async function scheduleReviews(env: MediaDiscoveryEnv): Promise<void> {
  try { await scheduleReviewEvidence(env.MEDIA_DB, env.MEDIA_DISCOVERY_QUEUE); }
  catch { console.warn(JSON.stringify({ event: 'review_evidence_schedule_failed' })); }
}

async function scheduleMetadata(env: MediaDiscoveryEnv): Promise<void> {
  try { await scheduleArticleMetadata(env.MEDIA_DB, env.MEDIA_DISCOVERY_QUEUE,
    env.MEDIA_METADATA_DISPATCH_LIMIT); }
  catch { console.warn(JSON.stringify({ event: 'publisher_metadata_schedule_failed' })); }
}

async function scheduleAdmission(env: MediaDiscoveryEnv): Promise<void> {
  try { await schedulePublisherAdmission(env.MEDIA_DB, env.MEDIA_DISCOVERY_QUEUE); }
  catch { console.warn(JSON.stringify({ event: 'publisher_admission_schedule_failed' })); }
}

async function reconcileSocialQueues(env: MediaDiscoveryEnv): Promise<void> {
  try { await reconcileBlueskyQueue(env); }
  catch { console.error(JSON.stringify({ event: 'bluesky_wakeup_failed' })); }
  try { await reconcileFacebookQueue(env); }
  catch { console.error(JSON.stringify({ event: 'facebook_wakeup_failed' })); }
  try { await reconcileThreadsQueue(env); }
  catch { console.error(JSON.stringify({ event: 'threads_wakeup_failed' })); }
}

const NEURON_MICRO_UNITS = 1_000_000;
const MAX_EMPTY_GDELT_START_BODY_READS = 8;

export async function assertEmptyGdeltStartBody(request: Request): Promise<void> {
  const declared = request.headers.get('content-length')?.trim() ?? '';
  if (/^\d+$/.test(declared) && Number(declared) > 0) {
    throw new Error('gdelt_start_body_forbidden');
  }
  if (request.body === null) return;

  const reader = request.body.getReader();
  try {
    for (let reads = 0; reads < MAX_EMPTY_GDELT_START_BODY_READS; reads++) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value.byteLength > 0) throw new Error('gdelt_start_body_forbidden');
    }
    throw new Error('gdelt_start_body_forbidden');
  } finally {
    try { await reader.cancel(); }
    catch { /* The body is already closed or cancelled. */ }
    reader.releaseLock();
  }
}

async function readGdeltJson(request: Request): Promise<unknown> {
  if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !==
      'application/json') throw new Error('gdelt_json_content_type_required');
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > GDELT_MAX_INGEST_BODY_BYTES) throw new Error('gdelt_ingest_body_too_large');
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > GDELT_MAX_INGEST_BODY_BYTES) throw new Error('gdelt_ingest_body_too_large');
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)); }
  catch { throw new Error('gdelt_invalid_json'); }
}

function noStore(value: unknown, status = 200): Response {
  const response = json(value, status);
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

async function enqueueSyndicationIndex(env: MediaDiscoveryEnv, hashes: string[]): Promise<void> {
  const messages = [];
  for (let i = 0; i < hashes.length; i += SYNDICATION_INDEX_BATCH) {
    messages.push({ body: { type: 'syndication_index' as const,
      hashes: hashes.slice(i, i + SYNDICATION_INDEX_BATCH) } });
  }
  await env.MEDIA_DISCOVERY_QUEUE.sendBatch(messages);
}

async function handleGdeltIngest(request: Request, env: MediaDiscoveryEnv,
  pathname: string): Promise<Response> {
  if (request.method !== 'POST') {
    const response = noStore({ error: 'method_not_allowed' }, 405);
    response.headers.set('Allow', 'POST');
    return response;
  }
  if (!await secretMatches(request.headers.get('x-uk-aq-gdelt-ingest-secret'),
    env.UK_AQ_MEDIA_GDELT_INGEST_SECRET)) return noStore({ error: 'unauthorized' }, 401);
  try {
    if (pathname === '/gdelt/web-ngrams/runs/start') {
      await assertEmptyGdeltStartBody(request);
      return noStore(await startGdeltRun(env.MEDIA_DB));
    }
    const body = await readGdeltJson(request);
    if (pathname === '/gdelt/web-ngrams/files/start') {
      return noStore(await startGdeltFile(env.MEDIA_DB, body));
    }
    if (pathname === '/gdelt/web-ngrams/files/chunk') {
      return noStore(await ingestGdeltChunk(env.MEDIA_DB, body, new Date(), hashes => enqueueSyndicationIndex(env, hashes)));
    }
    if (pathname === '/gdelt/web-ngrams/files/complete') {
      return noStore(await completeGdeltFile(env.MEDIA_DB, body));
    }
    if (pathname === '/gdelt/web-ngrams/runs/finish') {
      return noStore(await finishGdeltRun(env.MEDIA_DB, body));
    }
    if (pathname === '/gdelt/web-ngrams/runs/fail') {
      return noStore(await failGdeltRun(env.MEDIA_DB, body));
    }
    return noStore({ error: 'not_found' }, 404);
  } catch (error) {
    const known = error instanceof Error && /^gdelt_[a-z0-9_]+$/.test(error.message);
    const code = known
      ? error.message.slice(0, 100) : 'gdelt_ingest_failed';
    console.error(JSON.stringify({ event: 'gdelt_ingest_failed', error_code: code }));
    return noStore({ error: code }, code.endsWith('_not_found') ? 404 : known ? 400 : 503);
  }
}

function configuredDisplayTitleAi(env: MediaDiscoveryEnv): DisplayTitleAiRuntime | undefined {
  const model = String(env.MEDIA_AI_MODEL).trim();
  const perRun = Number(env.MEDIA_AI_MAX_REQUESTS_PER_RUN);
  const dailyNeuronBudget = Number(env.MEDIA_AI_DAILY_NEURON_BUDGET);
  const accountFreeNeurons = Number(env.MEDIA_AI_ACCOUNT_FREE_NEURONS_PER_DAY);
  const maximumTitlesPerRequest = Number(env.MEDIA_AI_MAX_TITLES_PER_REQUEST);
  if (!/^@cf\/[a-z0-9._/-]+$/i.test(model) || model.length > 200 ||
      !Number.isSafeInteger(perRun) || perRun < 1 || perRun > 10 ||
      !Number.isSafeInteger(dailyNeuronBudget) || dailyNeuronBudget < 1 ||
      !Number.isSafeInteger(accountFreeNeurons) || accountFreeNeurons < 1 ||
      dailyNeuronBudget > accountFreeNeurons ||
      !Number.isSafeInteger(dailyNeuronBudget * NEURON_MICRO_UNITS) ||
      !Number.isSafeInteger(accountFreeNeurons * NEURON_MICRO_UNITS) ||
      !Number.isSafeInteger(maximumTitlesPerRequest) ||
      maximumTitlesPerRequest < 1 || maximumTitlesPerRequest > 5 ||
      displayTitleNeuronRates(model) === null) {
    console.warn(JSON.stringify({ event: 'display_title_ai_configuration_disabled' }));
    return undefined;
  }
  return { binding: env.AI, model, maximum_requests_per_run: perRun,
    daily_neuron_budget: dailyNeuronBudget,
    account_free_neurons_per_day: accountFreeNeurons,
    maximum_titles_per_request: maximumTitlesPerRequest };
}

async function loadPublisherRssSource(db: D1Database, sourceKey: string) {
  try { return await loadSource(db, sourceKey); }
  catch (error) {
    const code = error instanceof SyntaxError ? 'invalid_discovery_config_json'
      : error instanceof z.ZodError ? 'invalid_source_schema' : null;
    if (!code) throw error;
    console.warn(JSON.stringify({ event: 'publisher_rss_config_mismatch', source_key: sourceKey, code }));
    return null;
  }
}

async function enqueueScheduledDiscovery(env: MediaDiscoveryEnv, dispatchedAt = Date.now()): Promise<number> {
  try {
    // This explicit adapter allowlist prevents enabling unfinished publishers through D1 alone.
    // Request data never participates in this internally selected, bounded work list.
    const [aqn, guardian, bbc, sky, independent, carbonBrief, openaq, physOrg, exeter,
      impactOnUrbanHealth, seeTheAir, climateWithBrian, healthyAirCoalition, familiesForCleanAir, mumsForLungs, breatheLondonCommunities,
      cleanAirFund, dsawsp, caws, ncas, globalActionPlan, ...newsIndexes] = await Promise.all([
      loadSource(env.MEDIA_DB, 'air-quality-news'),
      loadSource(env.MEDIA_DB, 'the-guardian'),
      loadPublisherRssSource(env.MEDIA_DB, 'bbc-news'),
      loadPublisherRssSource(env.MEDIA_DB, 'sky-news'),
      loadPublisherRssSource(env.MEDIA_DB, 'the-independent'),
      loadPublisherRssSource(env.MEDIA_DB, 'carbon-brief'),
      loadPublisherRssSource(env.MEDIA_DB, OPENAQ_SOURCE_KEY),
      loadPublisherRssSource(env.MEDIA_DB, 'phys-org'),
      loadPublisherRssSource(env.MEDIA_DB, 'university-of-exeter'),
      loadPublisherRssSource(env.MEDIA_DB, 'impact-on-urban-health'),
      loadPublisherRssSource(env.MEDIA_DB, 'see-the-air'),
      loadPublisherRssSource(env.MEDIA_DB, 'climate-with-brian'),
      loadPublisherRssSource(env.MEDIA_DB, 'healthy-air-coalition'),
      loadSource(env.MEDIA_DB, 'families-for-clean-air'),
      loadPublisherRssSource(env.MEDIA_DB, 'mums-for-lungs'),
      loadPublisherRssSource(env.MEDIA_DB, 'breathe-london-communities'),
      loadSource(env.MEDIA_DB, 'clean-air-fund'),
      loadSource(env.MEDIA_DB, 'dsawsp'),
      loadSource(env.MEDIA_DB, 'communities-against-woodsmoke'),
      loadSource(env.MEDIA_DB, 'ncas'),
      loadSource(env.MEDIA_DB, GLOBAL_ACTION_PLAN_SOURCE_KEY),
      ...NEWS_INDEX_SOURCE_KEYS.map(key => loadSource(env.MEDIA_DB, key)
        .catch(() => {
          console.error(JSON.stringify({ event: 'news_index_source_load_failed', source_key: key }));
          return null;
        })),
    ]);
    const messages: DiscoveryMessage[] = [];
    const cooldowns = await publisherRssCooldowns(env.MEDIA_DB);
    if (aqn?.enabled) messages.push({ type: 'source_scan', source_key: 'air-quality-news' });
    if (guardian?.enabled) {
      const rules = await loadAuthorRules(env.MEDIA_DB, 'the-guardian');
      for (const routeKey of scheduledGuardianRouteKeys(guardian, rules)) {
        messages.push({ type: 'source_scan', source_key: 'the-guardian', route_key: routeKey });
      }
    }
    // Broad-topic RSS publishers use AQ relevance filtering. Specialist sources
    // apply their existing source-specific inclusion rules and configured publication policies.
    for (const source of [bbc, sky, independent, carbonBrief, physOrg, exeter,
      impactOnUrbanHealth, seeTheAir, climateWithBrian, healthyAirCoalition,
      mumsForLungs, breatheLondonCommunities]) {
      if (!source?.enabled) continue;
      const notBefore = cooldowns.get(source.source_key);
      if (notBefore) {
        console.info(JSON.stringify({ event: 'publisher_rss_schedule_deferred',
          source_key: source.source_key, retry_not_before: notBefore }));
        continue;
      }
      for (const routeKey of configuredPublisherRssRouteKeys(source)) {
        messages.push({ type: 'source_scan', source_key: source.source_key, route_key: routeKey });
      }
    }
    if (cleanAirFund?.enabled && configuredCleanAirFundIndex(cleanAirFund)) {
      messages.push({ type: 'source_scan', source_key: 'clean-air-fund',
        route_key: CLEAN_AIR_FUND_INDEX_ROUTE_KEY });
    }
    if (cleanAirFund?.enabled && configuredCleanAirFundResources(cleanAirFund)) {
      messages.push({ type: 'source_scan', source_key: 'clean-air-fund',
        route_key: CLEAN_AIR_FUND_RESOURCES_ROUTE_KEY });
    }
    if (dsawsp?.enabled && configuredDsawspIndex(dsawsp)) {
      messages.push({ type: 'source_scan', source_key: 'dsawsp',
        route_key: DSAWSP_INDEX_ROUTE_KEY });
    }
    if (caws?.enabled && configuredCawsIndex(caws)) {
      messages.push({ type: 'source_scan', source_key: 'communities-against-woodsmoke',
        route_key: CAWS_INDEX_ROUTE_KEY });
    }
    if (ncas?.enabled) {
      for (const routeKey of configuredNcasRouteKeys(ncas)) {
        messages.push({ type: 'source_scan', source_key: 'ncas', route_key: routeKey });
      }
    }
    if (familiesForCleanAir && configuredFamiliesForCleanAirIndex(familiesForCleanAir)) {
      messages.push({ type: 'source_scan', source_key: FAMILIES_FOR_CLEAN_AIR_SOURCE_KEY,
        route_key: FAMILIES_FOR_CLEAN_AIR_INDEX_ROUTE_KEY });
    }
    if (globalActionPlan && configuredGlobalActionPlanIndex(globalActionPlan)) {
      messages.push({ type: 'source_scan', source_key: GLOBAL_ACTION_PLAN_SOURCE_KEY,
        route_key: GLOBAL_ACTION_PLAN_INDEX_ROUTE_KEY });
    }
    for (const source of newsIndexes) {
      if (!source) continue;
      const routeKey = configuredNewsIndexRoute(source);
      if (routeKey) messages.push({ type: 'source_scan', source_key: source.source_key, route_key: routeKey });
    }
    if (messages.length) await env.MEDIA_DISCOVERY_QUEUE.sendBatch(messages.map(body => ({ body })));
    const queuedOpenAq = openaq && configuredPublisherRssRouteKeys(openaq).includes(OPENAQ_ROUTE_KEY)
      ? await enqueueOpenAqPoll(env, openAqPollPhase(openaq.discovery_config), dispatchedAt,
        cooldowns.get(OPENAQ_SOURCE_KEY)) : false;
    return messages.length + Number(queuedOpenAq);
  } catch {
    await recordQueueFailure(env.MEDIA_DB, 'discovery_schedule_failed');
    console.error(JSON.stringify({ event: 'discovery_schedule_failed' }));
    throw new Error('discovery_schedule_failed');
  }
}

async function enqueueOpenAqPoll(env: MediaDiscoveryEnv, phase: ReturnType<typeof openAqPollPhase>, dispatchedAt: number,
  cooldown: string | undefined): Promise<boolean> {
  if (phase.error) {
    console.warn(JSON.stringify({ event: 'publisher_rss_config_mismatch',
      source_key: OPENAQ_SOURCE_KEY, route_key: OPENAQ_ROUTE_KEY, code: phase.error,
      field: 'poll_phase_utc' }));
    return false;
  }
  if (cooldown) {
    console.info(JSON.stringify({ event: 'publisher_rss_schedule_deferred',
      source_key: OPENAQ_SOURCE_KEY, retry_not_before: cooldown }));
    return false;
  }
  const slot = openAqPollSlot(phase.hour, dispatchedAt);
  const now = Date.now();
  if (!openAqPollWindowIsOpen(slot, dispatchedAt) || !openAqPollWindowIsOpen(slot, now) ||
      !await claimOpenAqPollSlot(env.MEDIA_DB, slot, now)) return false;
  await env.MEDIA_DISCOVERY_QUEUE.send({ type: 'source_scan', source_key: OPENAQ_SOURCE_KEY,
    route_key: OPENAQ_ROUTE_KEY, normal_poll_slot: slot });
  console.info(JSON.stringify({ event: 'openaq_normal_poll_queued',
    slot_start_at: new Date(slot).toISOString() }));
  return true;
}

export default {
  async fetch(request, env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/gdelt/web-ngrams/')) {
      const response = await handleGdeltIngest(request, env, url.pathname);
      if (response.ok && url.pathname === '/gdelt/web-ngrams/files/chunk') {
        if (ctx) ctx.waitUntil(wakeNewsEmailOutbox(env));
        // Promotions may fill image metadata as well as creating approvals.
        try { await reconcileBlueskyQueue(env); }
        catch { console.error(JSON.stringify({ event: 'bluesky_wakeup_failed' })); }
        try { await reconcileThreadsQueue(env); }
        catch { console.error(JSON.stringify({ event: 'threads_wakeup_failed' })); }
      }
      return response;
    }
    if (url.pathname !== '/scheduler/run') return json({ error: 'not_found' }, 404);
    if (request.method !== 'POST') {
      const response = json({ error: 'method_not_allowed' }, 405);
      response.headers.set('Allow', 'POST');
      return response;
    }
    const suppliedSecret = request.headers.get('x-uk-aq-worker-http-secret');
    if (!await secretMatches(suppliedSecret, env.UK_AQ_MEDIA_WORKER_HTTP_SECRET)) {
      return json({ error: 'unauthorized' }, 401);
    }
    try {
      const queued = await enqueueScheduledDiscovery(env);
      return json({ ok: true, queued }, 202);
    } catch {
      return json({ error: 'discovery_schedule_failed' }, 503);
    } finally {
      await Promise.all([scheduleReviews(env), scheduleMetadata(env), scheduleAdmission(env)]);
      // Social recovery must not depend on publisher discovery enqueue succeeding.
      await reconcileSocialQueues(env);
    }
  },
  async scheduled(controller, env): Promise<void> {
    try { await enqueueScheduledDiscovery(env, controller.scheduledTime); }
    finally { await Promise.all([scheduleReviews(env), scheduleMetadata(env), scheduleAdmission(env), reconcileSocialQueues(env)]); }
  },
  async queue(batch, env, ctx?: ExecutionContext): Promise<void> {
    if (batch.queue === 'uk-aq-media-threads') {
      for (const message of batch.messages) await consumeThreads(message, env);
      return;
    }
    if (batch.queue === 'uk-aq-media-bluesky') {
      for (const message of batch.messages) await consumeBluesky(message, env);
      return;
    }
    if (batch.queue === 'uk-aq-media-facebook') {
      for (const message of batch.messages) await consumeFacebook(message, env);
      // A permitted local-copy acquisition in this path can also make an
      // existing automatic Bluesky intent ready; isolate the follow-up failure.
      try { await reconcileBlueskyQueue(env); }
      catch { console.error(JSON.stringify({ event: 'bluesky_wakeup_failed' })); }
      return;
    }
    if (batch.queue !== 'uk-aq-media-discovery') {
      for (const message of batch.messages) message.ack();
      console.error(JSON.stringify({ event: 'unknown_queue', queue: batch.queue.slice(0, 100) }));
      return;
    }
    for (const message of batch.messages) {
      const parsed = DiscoveryMessageSchema.safeParse(message.body);
      if (!parsed.success) {
        // Not operational in this phase: never acknowledge unimplemented work as completed.
        await recordQueueFailure(env.MEDIA_DB, 'unsupported_discovery_message', message.id, message.attempts);
        console.error(JSON.stringify({ event: 'unsupported_discovery_message', message_id: message.id }));
        message.retry({ delaySeconds: 300 });
        continue;
      }
      if (parsed.data.type === 'publisher_admission_recheck') {
        try { await recheckPublisherAdmission(env.MEDIA_DB, parsed.data.hash); message.ack(); }
        catch {
          console.warn(JSON.stringify({ event: 'publisher_admission_delivery_failed', attempt: message.attempts }));
          message.retry({ delaySeconds: 300 });
        }
        continue;
      }
      if (parsed.data.type === 'article_enrich') {
        try {
          await enrichPersistedArticle(env.MEDIA_DB, parsed.data.article_id);
          message.ack();
        } catch {
          console.warn(JSON.stringify({ event: 'publisher_metadata_delivery_failed',
            article_id: parsed.data.article_id, attempt: message.attempts }));
          message.retry({ delaySeconds: 300 });
        }
        continue;
      }
      if (parsed.data.type === 'article_review_evidence') {
        try {
          await processReviewEvidence(env.MEDIA_DB, parsed.data.article_id, parsed.data.token);
          message.ack();
        } catch {
          console.warn(JSON.stringify({ event: 'review_evidence_delivery_failed' }));
          message.retry({ delaySeconds: 300 });
        }
        continue;
      }
      if (parsed.data.type === 'syndication_index') {
        // Derived metadata only, in its own bounded D1 invocation. Do not run
        // discovery, AI, email wake-up or social reconciliation for this message.
        if (await indexSyndicationHashes(env.MEDIA_DB, parsed.data.hashes)) message.ack();
        else message.retry({ delaySeconds: 300 });
        continue;
      }
      try {
        const { normal_poll_slot: slot } = parsed.data;
        if (slot !== undefined && parsed.data.source_key === OPENAQ_SOURCE_KEY &&
            parsed.data.route_key === OPENAQ_ROUTE_KEY && message.attempts === 1 &&
            !openAqPollWindowIsOpen(slot, Date.now())) {
          console.info(JSON.stringify({ event: 'openaq_normal_poll_expired',
            message_id: message.id, slot_start_ms: slot }));
          message.ack();
          continue;
        }
        const gate = await publisherRssDeliveryGate(env.MEDIA_DB, parsed.data.source_key,
          parsed.data.route_key, message.timestamp);
        if (gate) {
          console.info(JSON.stringify({ event: `publisher_rss_message_${gate.kind}`,
            source_key: parsed.data.source_key, route_key: parsed.data.route_key ?? null,
            run_id: gate.run_id, queue_message_id: message.id, attempt: message.attempts,
            ...(gate.kind === 'cooldown' ? { retry_delay_seconds: gate.delaySeconds,
              retry_not_before: gate.notBefore } : {}) }));
          if (gate.kind === 'cooldown') message.retry({ delaySeconds: gate.delaySeconds });
          else message.ack();
          continue;
        }
        await runSourceScan(env.MEDIA_DB, parsed.data.source_key, parsed.data.route_key,
          message.id, message.attempts, configuredDisplayTitleAi(env), hashes => enqueueSyndicationIndex(env, hashes));
        if (ctx) ctx.waitUntil(wakeNewsEmailOutbox(env));
        await reconcileSocialQueues(env);
        message.ack();
      } catch (error) {
        const recordedValidationFailure = error instanceof ScanError && error.details.recorded_validation_failure;
        const retry = error instanceof ScanError ? error.details.retry : undefined;
        const delaySeconds = recordedValidationFailure ? null : retry
          ? Math.min(retry.delaySeconds,
            Math.max(1, Math.ceil((Date.parse(retry.notBefore) - Date.now()) / 1000))) : 300;
        console.error(JSON.stringify({ event: 'discovery_message_failed',
          message_id: message.id, source_key: parsed.data.source_key,
          route_key: parsed.data.route_key ?? null, attempt: message.attempts,
          run_id: error instanceof ScanError ? error.details.run_id ?? null : null,
          error_code: error instanceof ScanError ? error.code : 'source_scan_failed',
          retry_delay_seconds: delaySeconds, retry_not_before: retry?.notBefore ?? null,
          retry_reason: recordedValidationFailure ? null : retry?.reason ?? 'default',
          retry_decision: recordedValidationFailure ? 'next_scheduled_scan' : 'retry',
          ...(error instanceof ScanError && error.details.feed ? { feed: error.details.feed } : {}) }));
        if (delaySeconds === null) message.ack();
        else message.retry({ delaySeconds });
      }
    }
  },
} satisfies ExportedHandler<MediaDiscoveryEnv, unknown>;
