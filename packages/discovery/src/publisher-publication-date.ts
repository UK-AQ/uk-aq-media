import { z } from '@uk-aq-media/core';

const ISO_DATE = z.iso.date();
const ISO_INSTANT = z.iso.datetime({ offset: true, local: false });
const ISO_LOCAL_DATETIME = z.iso.datetime({ local: true });

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july',
  'august', 'september', 'october', 'november', 'december'];

export function writtenPublisherPublicationDate(raw: string): string | null {
  const value = raw.trim().toLowerCase();
  const dayFirst = /^(\d{1,2})\s+([a-z]+\.?),?\s+(\d{4})$/.exec(value);
  const monthFirst = /^([a-z]+\.?)\s+(\d{1,2}),?\s+(\d{4})$/.exec(value);
  const day = dayFirst?.[1] ?? monthFirst?.[2];
  const name = dayFirst?.[2] ?? monthFirst?.[1];
  const abbreviation = name?.replace(/\.$/, '');
  const month = MONTHS.findIndex(full => full === name || full.slice(0, 3) === abbreviation ||
    full === 'september' && abbreviation === 'sept') + 1;
  const year = dayFirst?.[3] ?? monthFirst?.[3];
  if (!day || !month || !year || year === '0000') return null;
  const date = `${year}-${String(month).padStart(2, '0')}-${day.padStart(2, '0')}`;
  return ISO_DATE.safeParse(date).success ? date : null;
}

export function publisherPublicationDate(raw: string | null): string | null {
  if (!raw) return null;
  if (ISO_DATE.safeParse(raw).success) return raw;
  const instant = raw.replace(/(T.*[+-]\d{2})(\d{2})$/, '$1:$2');
  if (!ISO_INSTANT.safeParse(instant).success) {
    // The publisher specified a calendar date but supplied no timezone.
    return ISO_LOCAL_DATETIME.safeParse(raw).success ? raw.slice(0, 10) : writtenPublisherPublicationDate(raw);
  }
  const date = new Date(instant);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function publicationEvidence(values: (string | null | undefined)[]): {
  publishedAt?: string | null; publishedAtConflict?: boolean; publishedAtInvalid?: boolean;
} {
  const dates = new Map<string, string>();
  const instantDays = new Set<string>();
  for (const value of values) {
    const date = publisherPublicationDate(value ?? null);
    if (date && value) {
      if (!dates.has(date)) dates.set(date, value);
      if (date.length > 10) instantDays.add(value.slice(0, 10));
    }
  }
  const instants = [...dates.keys()].filter(date => date.length > 10);
  const days = [...dates.keys()].filter(date => date.length === 10);
  if (instants.length > 1 || days.length > 1 || instants.length && days.some(day => !instantDays.has(day))) {
    return { publishedAtConflict: true };
  }
  const selected = instants[0] ?? days[0];
  return { publishedAt: selected ? dates.get(selected)! : null,
    ...(!selected && values.some(Boolean) ? { publishedAtInvalid: true } : {}) };
}
