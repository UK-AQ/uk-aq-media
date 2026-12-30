import { createGunzip } from 'node:zlib';
import { pipeline, Readable, Transform } from 'node:stream';
import { canonicalizeUrl } from '@uk-aq-media/core';
import {
  GDELT_CATCHUP_BUDGET_MS, GDELT_FILE_TIMEOUT_MS, GDELT_HEAD_TIMEOUT_MS,
  GDELT_INGEST_CHUNK_SIZE,
  GDELT_INGEST_TIMEOUT_MS, GDELT_MAX_DECOMPRESSED_BYTES,
  GDELT_MAX_INGEST_BODY_BYTES, GDELT_MAX_NGRAM_LINE_BYTES,
  GDELT_MAX_MATCHED_CANDIDATES_PER_FILE, GDELT_MAX_MATCHED_CANDIDATES_PER_RUN,
  GDELT_MAX_NEW_FILE_PAIRS, GDELT_MAX_NGRAM_COMPRESSED_BYTES,
  GDELT_MAX_TOC_COMPRESSED_BYTES, GDELT_MAX_TOC_LINE_BYTES, GDELT_MAX_TITLE_LENGTH,
  GDELT_MAX_UNRESOLVED_DOCID_SAMPLE,
  GdeltCandidateInputSchema, GdeltCoverageDocIdSchema,
  dateFromFileStamp, enumerateFileStamps, gdeltArticleIdentityUrl, gdeltFileUrls, gdeltSafeTarget,
  matchGdeltFamilies, type GdeltCandidateInput, type GdeltFamilyKey, type GdeltTocCoverage,
} from './contracts';

const PAIR_COHERENCE_SAMPLE_SIZE = 64;

type NgramMatch = Map<GdeltFamilyKey, Set<string>>;
export type GdeltFileKind = 'ngrams' | 'toc';

export class GdeltLineTooLargeError extends Error {
  readonly code = 'gdelt_line_too_large';

  constructor(readonly file_stamp: string, readonly file_kind: GdeltFileKind,
    readonly configured_limit_bytes: number, readonly observed_bytes: number) {
    super('gdelt_line_too_large');
    this.name = 'GdeltLineTooLargeError';
  }
}

export type GdeltTocResolutionDiagnostics = {
  matched_docid_count: number;
  unresolved_matched_docid_count: number;
  unresolved_matched_docid_sample: string[];
  singleton_recovery_rejected?: 'invalid_pair_format' | 'pair_coherence_unproven' | 'invalid_doc_id';
};

export class GdeltTocResolutionError extends Error {
  readonly code = 'gdelt_toc_missing_matched_docids';

  constructor(readonly file_stamp: string, readonly diagnostics: GdeltTocResolutionDiagnostics) {
    super('gdelt_toc_missing_matched_docids');
    this.name = 'GdeltTocResolutionError';
  }
}

export function warnPartialTocResolution(fileStamp: string,
  diagnostics: GdeltTocResolutionDiagnostics): void {
  if (diagnostics.unresolved_matched_docid_count === 0 ||
    diagnostics.unresolved_matched_docid_count >= diagnostics.matched_docid_count) return;
  console.warn(JSON.stringify({ event: 'gdelt_toc_partially_unresolved_matched_docids',
    file_stamp: fileStamp, ...diagnostics }));
}

export type GdeltFileScan = {
  candidates: GdeltCandidateInput[];
  ngram_rows: number;
  matches_seen: number;
  malformed_ngram_rows: number;
  malformed_toc_rows: number;
  toc_resolution: GdeltTocResolutionDiagnostics;
  toc_coverage: GdeltTocCoverage;
};

export type GdeltBatchResult = {
  ok: true;
  run_id: string;
  checkpoint_before: string | null;
  checkpoint_after: string;
  window_start: string;
  window_end: string;
  completed_through: string;
  minutes_checked: number;
};

export type GdeltCatchupResult = {
  checkpoint_before: string | null;
  checkpoint_after: string;
  safe_target: string;
  batches_completed: number;
  caught_up: boolean;
  elapsed_ms: number;
  termination_reason: 'caught_up' | 'budget_exhausted';
};

export class GdeltCatchupNoProgressError extends Error {
  readonly code = 'gdelt_catchup_no_progress';

  constructor(readonly checkpoint_before: string, readonly checkpoint_after: string,
    readonly safe_target: string, readonly batches_completed: number) {
    super('gdelt_catchup_no_progress');
    this.name = 'GdeltCatchupNoProgressError';
  }
}

function cleanText(value: string, maximum: number): string | null {
  const clean = value.normalize('NFKC').replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ').trim();
  return clean && [...clean].length <= maximum ? clean : null;
}

export function parseNgramLine(line: string): { doc_id: string; quadgram: string; count: number } {
  const fields = line.split('\t');
  if (fields.length !== 3) throw new Error('gdelt_ngram_tsv_invalid');
  const [rawDocId, rawQuadgram, rawCount] = fields;
  const doc_id = rawDocId ? cleanText(rawDocId, 200) : null;
  const quadgram = rawQuadgram ? cleanText(rawQuadgram, 4096) : null;
  const count = rawCount && /^\d+$/.test(rawCount) ? Number(rawCount) : NaN;
  if (!doc_id || !quadgram || !Number.isSafeInteger(count) || count < 1) {
    throw new Error('gdelt_ngram_tsv_invalid');
  }
  return { doc_id, quadgram, count };
}

function mergeFamilyMatches(target: NgramMatch, incoming: Map<GdeltFamilyKey, string[]>): void {
  for (const [family, phrases] of incoming) {
    const values = target.get(family) ?? new Set<string>();
    for (const phrase of phrases) values.add(phrase);
    target.set(family, values);
  }
}

export async function scanNgramLines(lines: AsyncIterable<string>,
  parseRow: (line: string) => ReturnType<typeof parseNgramLine> = parseNgramLine): Promise<{
  matched_docs: Map<string, NgramMatch>; ngram_rows: number; matches_seen: number;
  malformed_ngram_rows: number; document_id_sample: Set<string>;
}> {
  const document_id_sample = new Set<string>();
  const matched_docs = new Map<string, NgramMatch>();
  let ngram_rows = 0;
  let matches_seen = 0;
  let malformed_ngram_rows = 0;
  for await (const line of lines) {
    if (!line) continue;
    let parsed: ReturnType<typeof parseNgramLine>;
    try { parsed = parseRow(line); }
    catch (error) {
      if (error instanceof Error && error.message === 'gdelt_ngram_tsv_invalid') {
        malformed_ngram_rows++;
        continue;
      }
      throw error;
    }
    ngram_rows++;
    if (document_id_sample.size < PAIR_COHERENCE_SAMPLE_SIZE) {
      document_id_sample.add(parsed.doc_id);
    }
    const families = matchGdeltFamilies(parsed.quadgram);
    if (!families.size) continue;
    matches_seen++;
    const current = matched_docs.get(parsed.doc_id) ?? new Map<GdeltFamilyKey, Set<string>>();
    mergeFamilyMatches(current, families);
    matched_docs.set(parsed.doc_id, current);
    if (matched_docs.size > GDELT_MAX_MATCHED_CANDIDATES_PER_FILE) {
      throw new Error('gdelt_file_candidate_limit');
    }
  }
  if (ngram_rows === 0) throw new Error('gdelt_ngram_empty');
  return { matched_docs, ngram_rows, matches_seen, malformed_ngram_rows, document_id_sample };
}

function providerObservationDate(value: unknown): string | null {
  const text = typeof value === 'string' ||
    typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : null;
  if (text === null) return null;
  if (/^\d{14}$/.test(text)) {
    const iso = `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}T${text.slice(8, 10)}:${text.slice(10, 12)}:${text.slice(12, 14)}.000Z`;
    const date = new Date(iso);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  const date = new Date(text);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

type ParsedToc = { id: string; date: string; lang: string; title: string; url: string };

export function gdeltIngestResponseErrorCode(status: number, body: unknown): string {
  const error = body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>).error : null;
  return typeof error === 'string' && /^gdelt_[a-z0-9_]+$/.test(error) && error.length <= 100
    ? error : `gdelt_ingest_http_${status}`;
}

function normalisedEnglishLanguage(value: string): 'English' | null {
  const language = value.normalize('NFKC').toLocaleLowerCase('en-GB').trim();
  return language === 'en' || language === 'english' ? 'English' : null;
}

function readTocRow(line: string): { id: string; metadata: ParsedToc | null } | null {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const id = typeof record.ID === 'string' || typeof record.ID === 'number'
    ? cleanText(String(record.ID), 200) : null;
  if (!id) return null;
  const date = providerObservationDate(record.date);
  const lang = typeof record.lang === 'string' ? cleanText(record.lang, 50) : null;
  const title = typeof record.title === 'string'
    ? cleanText(record.title, GDELT_MAX_TITLE_LENGTH) : null;
  const url = typeof record.url === 'string' ? record.url : null;
  return { id, metadata: date && lang && title && url ? { id, date, lang, title, url } : null };
}

export function parseTocLine(line: string): ParsedToc | null {
  return readTocRow(line)?.metadata ?? null;
}

export async function resolveTocLines(lines: AsyncIterable<string>, matchedDocs: Map<string, NgramMatch>,
  fileStamp: string,
  ngramEvidence?: { document_id_sample: ReadonlySet<string>; malformed_ngram_rows: number },
): Promise<{ candidates: GdeltCandidateInput[]; malformed_toc_rows: number;
    toc_resolution: GdeltTocResolutionDiagnostics; toc_coverage: GdeltTocCoverage }> {
  const singletonId = matchedDocs.size === 1 ? matchedDocs.keys().next().value : undefined;
  let singletonSeen = false;
  let unidentifiableTocRow = false;
  let pairCoherent = false;
  const unresolved = new Set(matchedDocs.keys());
  const candidates = new Map<string, GdeltCandidateInput>();
  let malformed_toc_rows = 0;
  let tocRows = 0;
  for await (const line of lines) {
    if (!line) continue;
    tocRows++;
    const row = readTocRow(line);
    if (!row) {
      unidentifiableTocRow = true;
      malformed_toc_rows++;
      continue;
    }
    if (row.id === singletonId) singletonSeen = true;
    const parsed = row.metadata;
    if (!parsed) { malformed_toc_rows++; continue; }
    const families = matchedDocs.get(parsed.id);
    if (!families) {
      if (singletonId !== undefined && !pairCoherent &&
        ngramEvidence?.document_id_sample.has(parsed.id)) {
        try {
          gdeltArticleIdentityUrl(parsed.url);
          pairCoherent = true;
        } catch { /* This row cannot establish pair coherence. */ }
      }
      continue;
    }
    unresolved.delete(parsed.id);
    const language = normalisedEnglishLanguage(parsed.lang);
    if (!language) continue;
    let identity: ReturnType<typeof gdeltArticleIdentityUrl>;
    let canonicalUrl: string;
    try {
      identity = gdeltArticleIdentityUrl(parsed.url);
      canonicalUrl = canonicalizeUrl(identity.raw_url, identity.publisher_host);
    } catch { malformed_toc_rows++; continue; }
    const incomingFamilies = [...families.entries()].map(([family_key, phrases]) => ({
      family_key, matched_phrases: [...phrases].sort(),
    }));
    const existing = candidates.get(canonicalUrl);
    if (existing) {
      const merged = new Map(existing.families.map(family =>
        [family.family_key, new Set(family.matched_phrases)]));
      for (const family of incomingFamilies) {
        const phrases = merged.get(family.family_key) ?? new Set<string>();
        for (const phrase of family.matched_phrases) phrases.add(phrase);
        merged.set(family.family_key, phrases);
      }
      existing.families = [...merged.entries()].map(([family_key, phrases]) => ({
        family_key, matched_phrases: [...phrases].sort(),
      })).sort((left, right) => left.family_key.localeCompare(right.family_key));
      if (parsed.date > existing.provider_observed_at) {
        existing.provider_observed_at = parsed.date;
        existing.title = parsed.title;
      }
    } else {
      candidates.set(canonicalUrl, GdeltCandidateInputSchema.parse({
        url: identity.raw_url, title: parsed.title, language,
        provider_observed_at: parsed.date,
        families: incomingFamilies.sort((left, right) => left.family_key.localeCompare(right.family_key)),
      }));
    }
  }
  if (tocRows === 0) throw new Error('gdelt_toc_empty');
  const toc_resolution: GdeltTocResolutionDiagnostics = {
    matched_docid_count: matchedDocs.size,
    unresolved_matched_docid_count: unresolved.size,
    unresolved_matched_docid_sample: [...unresolved].sort()
      .filter(id => GdeltCoverageDocIdSchema.safeParse(id).success)
      .slice(0, GDELT_MAX_UNRESOLVED_DOCID_SAMPLE),
  };
  const toc_coverage: GdeltTocCoverage = {
    matched_docid_count: matchedDocs.size,
    unresolved_matched_docid_count: unresolved.size,
  };
  if (matchedDocs.size > 0 && unresolved.size === matchedDocs.size) {
    if (singletonId !== undefined && ngramEvidence) {
      const safeId = GdeltCoverageDocIdSchema.safeParse(singletonId);
      if (!safeId.success) {
        toc_resolution.singleton_recovery_rejected = 'invalid_doc_id';
      } else if (ngramEvidence.malformed_ngram_rows > 0 || unidentifiableTocRow) {
        toc_resolution.singleton_recovery_rejected = 'invalid_pair_format';
      } else if (!pairCoherent) {
        toc_resolution.singleton_recovery_rejected = 'pair_coherence_unproven';
      } else {
        toc_coverage.exception = { doc_id: safeId.data,
          reason: singletonSeen ? 'unusable_metadata' : 'missing_id' };
      }
    }
    if (!toc_coverage.exception) throw new GdeltTocResolutionError(fileStamp, toc_resolution);
  }
  if (candidates.size > GDELT_MAX_MATCHED_CANDIDATES_PER_FILE) {
    throw new Error('gdelt_file_candidate_limit');
  }
  return { candidates: [...candidates.values()], malformed_toc_rows, toc_resolution, toc_coverage };
}

function byteGuard(maximum: number, code: string): Transform {
  let bytes = 0;
  return new Transform({ transform(chunk: Buffer, _encoding, callback) {
    bytes += chunk.byteLength;
    callback(bytes > maximum ? new Error(code) : null, chunk);
  } });
}

export async function* boundedLines(stream: Readable, fileStamp: string, fileKind: GdeltFileKind,
  lineLimit: number): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  let pending = '';
  const assertBounded = (value: string): void => {
    const observedBytes = Buffer.byteLength(value);
    if (observedBytes > lineLimit) {
      throw new GdeltLineTooLargeError(fileStamp, fileKind, lineLimit, observedBytes);
    }
  };
  for await (const chunk of stream) {
    pending += decoder.decode(chunk as Uint8Array, { stream: true });
    let newline: number;
    while ((newline = pending.indexOf('\n')) >= 0) {
      let line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      assertBounded(line);
      yield line;
    }
    assertBounded(pending);
  }
  pending += decoder.decode();
  if (pending) {
    assertBounded(pending);
    yield pending;
  }
}

async function gzipLines(url: string, compressedLimit: number, fileStamp: string,
  fileKind: GdeltFileKind, lineLimit: number): Promise<AsyncGenerator<string>> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), GDELT_FILE_TIMEOUT_MS);
  try {
    const response = await fetch(url, { redirect: 'manual', signal: controller.signal,
      headers: { Accept: 'application/gzip, application/octet-stream',
        'User-Agent': 'UK-AQ-Media-GDELT/1.0' } });
    if (response.status >= 300 && response.status < 400) throw new Error('gdelt_redirect_rejected');
    if (!response.ok || !response.body) throw new Error(`gdelt_file_http_${response.status}`);
    const length = Number(response.headers.get('content-length') ?? 0);
    if (Number.isFinite(length) && length > compressedLimit) throw new Error('gdelt_compressed_too_large');
    const input = Readable.fromWeb(response.body as never);
    const output = byteGuard(GDELT_MAX_DECOMPRESSED_BYTES, 'gdelt_decompressed_too_large');
    // Forward failures from every stage to the stream consumed by boundedLines.
    pipeline(input, byteGuard(compressedLimit, 'gdelt_compressed_too_large'),
      createGunzip(), output, () => {});
    return (async function* () {
      try {
        yield* boundedLines(output, fileStamp, fileKind, lineLimit);
      } catch (error) {
        if (controller.signal.aborted) throw new Error('gdelt_file_timeout');
        throw error;
      } finally {
        clearTimeout(timeout);
        if (!output.destroyed) output.destroy();
      }
    })();
  } catch (error) {
    clearTimeout(timeout);
    if (controller.signal.aborted) throw new Error('gdelt_file_timeout');
    throw error;
  }
}

async function scanFilePair(stamp: string): Promise<GdeltFileScan> {
  const urls = gdeltFileUrls(stamp);
  const ngrams = await gzipLines(urls.ngrams, GDELT_MAX_NGRAM_COMPRESSED_BYTES,
    stamp, 'ngrams', GDELT_MAX_NGRAM_LINE_BYTES);
  const matched = await scanNgramLines(ngrams);
  const toc = await gzipLines(urls.toc, GDELT_MAX_TOC_COMPRESSED_BYTES,
    stamp, 'toc', GDELT_MAX_TOC_LINE_BYTES);
  const resolved = await resolveTocLines(toc, matched.matched_docs, stamp, matched);
  return { candidates: resolved.candidates, ngram_rows: matched.ngram_rows,
    matches_seen: matched.matches_seen, malformed_ngram_rows: matched.malformed_ngram_rows,
    malformed_toc_rows: resolved.malformed_toc_rows, toc_resolution: resolved.toc_resolution,
    toc_coverage: resolved.toc_coverage };
}

type PairState = 'missing' | 'complete';

async function objectState(url: string, maximum: number): Promise<'missing' | 'present'> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), GDELT_HEAD_TIMEOUT_MS);
  try {
    const response = await fetch(url, { method: 'HEAD', redirect: 'manual', signal: controller.signal,
      headers: { 'User-Agent': 'UK-AQ-Media-GDELT/1.0' } });
    if (response.status === 404) return 'missing';
    if (response.status >= 300 && response.status < 400) throw new Error('gdelt_redirect_rejected');
    if (!response.ok) throw new Error(`gdelt_head_http_${response.status}`);
    const length = Number(response.headers.get('content-length') ?? 0);
    if (Number.isFinite(length) && length > maximum) throw new Error('gdelt_compressed_too_large');
    return 'present';
  } catch (error) {
    if (controller.signal.aborted) throw new Error('gdelt_head_timeout');
    throw error;
  } finally { clearTimeout(timeout); }
}

async function pairState(stamp: string): Promise<PairState> {
  const urls = gdeltFileUrls(stamp);
  const [ngram, toc] = await Promise.all([
    objectState(urls.ngrams, GDELT_MAX_NGRAM_COMPRESSED_BYTES),
    objectState(urls.toc, GDELT_MAX_TOC_COMPRESSED_BYTES),
  ]);
  if (ngram === 'missing' && toc === 'missing') return 'missing';
  if (ngram !== 'present' || toc !== 'present') throw new Error('gdelt_incomplete_file_pair');
  return 'complete';
}

class IngestClient {
  constructor(private readonly baseUrl: string, private readonly secret: string) {}

  private async post(path: string, body?: unknown): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), GDELT_INGEST_TIMEOUT_MS);
    const json = body === undefined ? '' : JSON.stringify(body);
    if (Buffer.byteLength(json) > GDELT_MAX_INGEST_BODY_BYTES) throw new Error('gdelt_ingest_body_too_large');
    try {
      const response = await fetch(new URL(path, this.baseUrl), { method: 'POST', redirect: 'manual',
        signal: controller.signal, headers: { 'x-uk-aq-gdelt-ingest-secret': this.secret,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: json || undefined });
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > 64 * 1024) throw new Error('gdelt_ingest_response_too_large');
      let parsed: unknown;
      try { parsed = JSON.parse(new TextDecoder().decode(bytes)); }
      catch {
        throw new Error(response.ok ? 'gdelt_ingest_invalid_json' :
          `gdelt_ingest_http_${response.status}`);
      }
      if (!response.ok) throw new Error(gdeltIngestResponseErrorCode(response.status, parsed));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`gdelt_ingest_http_${response.status}`);
      }
      return parsed as Record<string, unknown>;
    } finally { clearTimeout(timeout); }
  }

  start(): Promise<Record<string, unknown>> { return this.post('/gdelt/web-ngrams/runs/start'); }
  startFile(body: unknown): Promise<Record<string, unknown>> {
    return this.post('/gdelt/web-ngrams/files/start', body);
  }
  chunk(body: unknown): Promise<Record<string, unknown>> {
    return this.post('/gdelt/web-ngrams/files/chunk', body);
  }
  completeFile(body: unknown): Promise<Record<string, unknown>> {
    return this.post('/gdelt/web-ngrams/files/complete', body);
  }
  finish(body: unknown): Promise<Record<string, unknown>> {
    return this.post('/gdelt/web-ngrams/runs/finish', body);
  }
  async fail(body: unknown): Promise<void> { try { await this.post('/gdelt/web-ngrams/runs/fail', body); } catch {} }
}

function errorCode(error: unknown): string {
  const value = error instanceof Error ? error.message : 'gdelt_batch_failed';
  return /^gdelt_[a-z0-9_]+$/.test(value) ? value.slice(0, 100) : 'gdelt_batch_failed';
}

function responseFileStamp(value: unknown, errorCode: string): string {
  if (typeof value !== 'string') throw new Error(errorCode);
  try { dateFromFileStamp(value); } catch { throw new Error(errorCode); }
  return value;
}

export async function runGdeltBatch(baseUrl: string, secret: string): Promise<GdeltBatchResult> {
  if (!baseUrl.startsWith('https://') || secret.length < 32) throw new Error('gdelt_batch_config_invalid');
  const client = new IngestClient(baseUrl, secret);
  const started = await client.start();
  const runId = String(started.run_id ?? '');
  const checkpointBefore = started.checkpoint_before === null ? null :
    responseFileStamp(started.checkpoint_before, 'gdelt_ingest_start_invalid');
  const start = responseFileStamp(started.window_start, 'gdelt_ingest_start_invalid');
  const end = responseFileStamp(started.window_end, 'gdelt_ingest_start_invalid');
  const processed = new Set(Array.isArray(started.processed_file_stamps)
    ? started.processed_file_stamps.map(String) : []);
  if (!runId) throw new Error('gdelt_ingest_start_invalid');
  let missing = 0;
  let replayed = 0;
  let newFiles = 0;
  let runCandidates = 0;
  let completedThrough = start;
  try {
    for (const stamp of enumerateFileStamps(start, end)) {
      if (processed.has(stamp)) { replayed++; completedThrough = stamp; continue; }
      const state = await pairState(stamp);
      if (state === 'missing') { missing++; completedThrough = stamp; continue; }
      if (newFiles >= GDELT_MAX_NEW_FILE_PAIRS) break;
      const scan = await scanFilePair(stamp);
      warnPartialTocResolution(stamp, scan.toc_resolution);
      if (runCandidates + scan.candidates.length > GDELT_MAX_MATCHED_CANDIDATES_PER_RUN) break;
      runCandidates += scan.candidates.length;
      const expectedChunks = Math.ceil(scan.candidates.length / GDELT_INGEST_CHUNK_SIZE);
      const fileStart = await client.startFile({ run_id: runId, file_stamp: stamp,
        expected_chunks: expectedChunks, candidate_count: scan.candidates.length,
        ngram_rows: scan.ngram_rows, matches_seen: scan.matches_seen,
        malformed_ngram_rows: scan.malformed_ngram_rows,
        malformed_toc_rows: scan.malformed_toc_rows, toc_coverage: scan.toc_coverage });
      if (fileStart.ok !== true) throw new Error('gdelt_ingest_file_start_invalid');
      if (scan.toc_coverage.exception) {
        console.warn(JSON.stringify({ event: 'gdelt_toc_coverage_exception', file_stamp: stamp,
          ...scan.toc_coverage }));
      }
      if (fileStart.replayed === true) { replayed++; completedThrough = stamp; continue; }
      for (let index = 0; index < expectedChunks; index++) {
        await client.chunk({ run_id: runId, file_stamp: stamp, chunk_index: index,
          candidates: scan.candidates.slice(index * GDELT_INGEST_CHUNK_SIZE,
            (index + 1) * GDELT_INGEST_CHUNK_SIZE) });
      }
      const completed = await client.completeFile({ run_id: runId, file_stamp: stamp });
      if (completed.ok !== true) throw new Error('gdelt_ingest_file_complete_invalid');
      newFiles++;
      completedThrough = stamp;
    }
    const finished = await client.finish({ run_id: runId, completed_through: completedThrough,
      missing_minutes: missing, complete_pairs_replayed: replayed });
    const checkpointAfter = responseFileStamp(finished.checkpoint_after,
      'gdelt_ingest_finish_invalid');
    const finishedThrough = responseFileStamp(finished.completed_through,
      'gdelt_ingest_finish_invalid');
    const minutesChecked = finished.minutes_checked;
    if (finished.run_id !== runId || finished.ok !== true ||
      !Number.isSafeInteger(minutesChecked) || Number(minutesChecked) < 1) {
      throw new Error('gdelt_ingest_finish_invalid');
    }
    return { ok: true, run_id: runId, checkpoint_before: checkpointBefore,
      checkpoint_after: checkpointAfter, window_start: start, window_end: end,
      completed_through: finishedThrough, minutes_checked: Number(minutesChecked) };
  } catch (error) {
    await client.fail({ run_id: runId, error_code: errorCode(error) });
    throw error;
  }
}

export async function runGdeltCatchup(runBatch: () => Promise<GdeltBatchResult>, options: {
  now?: () => Date;
  budget_ms?: number;
} = {}): Promise<GdeltCatchupResult> {
  const now = options.now ?? (() => new Date());
  const budgetMs = options.budget_ms ?? GDELT_CATCHUP_BUDGET_MS;
  if (!Number.isFinite(budgetMs) || budgetMs < 0) throw new Error('gdelt_catchup_config_invalid');
  const invocationStartedAt = now().getTime();
  if (!Number.isFinite(invocationStartedAt)) throw new Error('gdelt_catchup_config_invalid');
  const deadline = invocationStartedAt + budgetMs;
  let checkpointBefore: string | null = null;
  let hasCheckpointBefore = false;
  let batchesCompleted = 0;
  for (;;) {
    const batch = await runBatch();
    batchesCompleted++;
    if (!hasCheckpointBefore) {
      checkpointBefore = batch.checkpoint_before;
      hasCheckpointBefore = true;
    }
    const checkedAt = now();
    const checkedAtMs = checkedAt.getTime();
    if (!Number.isFinite(checkedAtMs)) throw new Error('gdelt_catchup_config_invalid');
    const safeTarget = gdeltSafeTarget(checkedAt);
    const elapsedMs = Math.max(0, checkedAtMs - invocationStartedAt);
    if (batch.checkpoint_after >= safeTarget) {
      return { checkpoint_before: checkpointBefore, checkpoint_after: batch.checkpoint_after,
        safe_target: safeTarget, batches_completed: batchesCompleted, caught_up: true,
        elapsed_ms: elapsedMs, termination_reason: 'caught_up' };
    }
    if (batch.checkpoint_before !== null &&
      batch.checkpoint_after <= batch.checkpoint_before) {
      throw new GdeltCatchupNoProgressError(batch.checkpoint_before, batch.checkpoint_after,
        safeTarget, batchesCompleted);
    }
    if (checkedAtMs >= deadline) {
      return { checkpoint_before: checkpointBefore, checkpoint_after: batch.checkpoint_after,
        safe_target: safeTarget, batches_completed: batchesCompleted, caught_up: false,
        elapsed_ms: elapsedMs, termination_reason: 'budget_exhausted' };
    }
  }
}

export function fixtureLines(values: readonly string[]): AsyncIterable<string> {
  return (async function* () { for (const value of values) yield value; })();
}
