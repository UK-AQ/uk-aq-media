import { publisherPublicationDate } from './publisher-publication-date';

// 1 = provider placeholder, 2 = first-party placeholder, 3 = confirmed password requirement.
export type PublisherRestriction = 0 | 1 | 2 | 3;

export function protectedHeadline(value: string | null | undefined): boolean {
  return /^\s*protected:\s*\S/i.test(value ?? '');
}

export function publisherAdmissionEvidence(observed: {
  title?: string | null; published_at?: string | null; publisher_restriction?: PublisherRestriction;
}, firstParty: boolean, now: string) {
  const date = publisherPublicationDate(observed.published_at ?? null);
  // Midnight is a scheduling boundary only. The observed date remains date-only.
  const boundary = date?.length === 10 ? date + 'T00:00:00.000Z' : date;
  const futureAt = boundary && boundary > now ? boundary : null;
  const restriction: PublisherRestriction = observed.publisher_restriction ??
    (protectedHeadline(observed.title) ? firstParty ? 2 : 1 : 0);
  return { date, futureAt, restriction, deferred: Boolean(futureAt || restriction) };
}

export function passwordFormMarker(html: string): boolean {
  // WordPress emits this dedicated form class. Require a password input in
  // that form, excluding comments and script/template contents.
  const markup = html.replace(/<!--[\s\S]*?(?:-->|$)|<(script|style|template)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '');
  for (const form of markup.matchAll(/<form\b([^>]{0,4096})>([\s\S]{0,8192}?)(?:<\/form\s*>|$)/gi)) {
    const classes = /(?:^|\s)class\s*=\s*(['"])([^'"]*)\1/i.exec(form[1] ?? '')?.[2];
    if (!classes?.split(/\s+/).includes('post-password-form')) continue;
    if (/<input\b[^>]*\btype\s*=\s*(?:"password"|'password'|password(?=[\s/>]))/i.test(form[2] ?? '')) return true;
  }
  return false;
}
