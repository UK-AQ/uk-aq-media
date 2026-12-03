import { OPENAQ_ROUTE_KEY, OPENAQ_SOURCE_KEY } from '@uk-aq-media/core';

export { OPENAQ_ROUTE_KEY, OPENAQ_SOURCE_KEY };

const HOUR_MS = 60 * 60 * 1_000;
export const NORMAL_DISCOVERY_INTERVAL_MS = 2 * HOUR_MS;
export const OPENAQ_POLL_INTERVAL_MS = 6 * HOUR_MS;

export function openAqPollPhase(config: unknown):
  { hour: number; phase: '00' | '02' | '04'; error: null } |
  { hour: null; error: 'openaq_poll_phase_missing' | 'openaq_poll_phase_invalid' } {
  const routes = config && typeof config === 'object' && 'routes' in config ? config.routes : undefined;
  const route = Array.isArray(routes) ? routes.find(route => route?.route_key === OPENAQ_ROUTE_KEY) : undefined;
  const value: unknown = route?.poll_phase_utc;
  if (value === undefined) return { hour: null, error: 'openaq_poll_phase_missing' };
  if (value !== '00' && value !== '02' && value !== '04') {
    return { hour: null, error: 'openaq_poll_phase_invalid' };
  }
  return { hour: Number(value), phase: value, error: null };
}

export function openAqPollSlot(phaseHour: number, now: number): number {
  const phaseMs = phaseHour * HOUR_MS;
  return Math.floor((now - phaseMs) / OPENAQ_POLL_INTERVAL_MS) * OPENAQ_POLL_INTERVAL_MS + phaseMs;
}

export function openAqPollWindowIsOpen(slot: number, now: number): boolean {
  return now >= slot && now < slot + NORMAL_DISCOVERY_INTERVAL_MS;
}

export function nextOpenAqPollSlot(phaseHour: number, now: number,
  claimedSlot: number | null, cooldown: string | undefined): number {
  const slot = openAqPollSlot(phaseHour, now);
  if (!cooldown && (claimedSlot === null || claimedSlot < slot) && openAqPollWindowIsOpen(slot, now)) {
    return slot;
  }
  const earliest = Math.max(now, claimedSlot === null ? now : claimedSlot + 1,
    cooldown ? Date.parse(cooldown) : now);
  const candidate = openAqPollSlot(phaseHour, earliest);
  return candidate === earliest ? candidate : candidate + OPENAQ_POLL_INTERVAL_MS;
}

export async function lastClaimedOpenAqPollSlot(db: D1Database): Promise<number | null> {
  return db.prepare('SELECT slot_start_ms FROM media_openaq_poll_slot WHERE singleton = 1')
    .first<number>('slot_start_ms');
}

export async function claimOpenAqPollSlot(db: D1Database, slot: number, now: number): Promise<boolean> {
  // Reserve before sending. A Queue error can be ambiguous, so retain the claim
  // until the next slot and surface the enqueue failure through the scheduler.
  const result = await db.prepare(`INSERT INTO media_openaq_poll_slot (singleton, slot_start_ms)
    SELECT 1, ? WHERE NOT EXISTS (
      SELECT 1 FROM media_discovery_runs WHERE source_key = ? AND retry_not_before > ?
    )
    ON CONFLICT(singleton) DO UPDATE SET slot_start_ms = excluded.slot_start_ms
    WHERE excluded.slot_start_ms > media_openaq_poll_slot.slot_start_ms`)
    .bind(slot, OPENAQ_SOURCE_KEY, new Date(now).toISOString()).run();
  if (!result.success) throw new Error('openaq_poll_claim_failed');
  return result.meta.changes === 1;
}
