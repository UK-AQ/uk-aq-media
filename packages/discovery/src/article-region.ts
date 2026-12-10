const CONSENT_STATE_CLASS = /^(?:cookies?|cookie[-_]consent|consent)(?:[-_](?:banner|notice|dialog|modal))?[-_](?:visible|hidden|open|closed|shown|active|inactive|accepted|declined|rejected|required|pending|enabled|disabled|given|denied)$/i;
const CONSENT_PRESENCE_CLASS = /^(?:has|show|showing|with)[-_](?:cookies?|cookie[-_]consent|consent)(?:[-_](?:banner|notice|dialog|modal))?$/i;
const FOOTER_LAYOUT_CLASS = /(?:^|\s)footer-push(?=\s|$)/i;
const SECTIONING_CHROME_TAGS = new Set(['aside', 'footer', 'nav']);
const NON_RENDERED_MARKUP_TAGS = new Set(['template', 'script', 'style']);
const CHROME_ROLE = /^(?:alertdialog|banner|complementary|contentinfo|dialog|navigation)$/i;
const RELATED_CONTENT_MARKERS = 'related|recommend(?:ed|ations)?|sidebar';
const CONSENT_UI_MARKERS = 'cookie|consent';
const CHROME_MARKER = regionMarkerPattern(
  `ad|ads|advert|advertisement|footer|menu|nav|recommendation|${RELATED_CONTENT_MARKERS}|${CONSENT_UI_MARKERS}`);
const UNRELATED_METADATA_MARKER = regionMarkerPattern(`${RELATED_CONTENT_MARKERS}|promo|teaser|breadcrumb|site-nav`);
const CONSENT_UI_MARKER = regionMarkerPattern(CONSENT_UI_MARKERS);
const VISUALLY_HIDDEN_CLASS = /(?:^|\s)(?:sr-only|visually-?hidden)(?=\s|$)/i;

export type ArticleAttribute = (name: string) => string | undefined;

export function regionMarkerPattern(terms: string): RegExp {
  return new RegExp(`(?:^|[\\s_-])(?:${terms})(?:$|[\\s_-])`, 'i');
}

export const articleAccessGate = regionMarkerPattern('paywall|post-password-form|access-gate|challenge-form|challenge-platform');

export function hasFooterLayoutClass(classes = ''): boolean {
  return FOOTER_LAYOUT_CLASS.test(classes);
}

export function articleRegionMarker(tag: string, id: string | undefined, classes = ''): string {
  // Only class tokens carry these exceptions. IDs and other markers still apply.
  const documentRoot = tag === 'html' || tag === 'body';
  if (documentRoot || hasFooterLayoutClass(classes)) {
    classes = classes.split(/\s+/).filter(token => !FOOTER_LAYOUT_CLASS.test(token) &&
      !(documentRoot && (CONSENT_STATE_CLASS.test(token) || CONSENT_PRESENCE_CLASS.test(token)))).join(' ');
  }
  return [id, classes].join(' ');
}

export function isArticleChrome(tag: string, role: string | undefined, marker: string): boolean {
  return isArticleChromeTag(tag) || CHROME_ROLE.test(role ?? '') || CHROME_MARKER.test(marker);
}

export function isArticleChromeTag(tag: string): boolean {
  return tag === 'dialog' || isSectioningChromeTag(tag);
}

export function isSectioningChromeTag(tag: string): boolean {
  return SECTIONING_CHROME_TAGS.has(tag);
}

export function isNonRenderedMarkupTag(tag: string): boolean {
  return NON_RENDERED_MARKUP_TAGS.has(tag);
}

export function isMainLandmark(tag: string, role: string | undefined): boolean {
  return tag === 'main' || role === 'main';
}

export function hasUnrelatedMetadataMarker(marker: string): boolean {
  return UNRELATED_METADATA_MARKER.test(marker);
}

export function hasConsentUiMarker(marker: string): boolean {
  return CONSENT_UI_MARKER.test(marker);
}

export function hasVisuallyHiddenClass(classes = ''): boolean {
  return VISUALLY_HIDDEN_CLASS.test(classes);
}

export function hasHiddenArticleAttribute(hidden: string | undefined, ariaHidden: string | undefined): boolean {
  return hidden !== undefined || ariaHidden === 'true';
}

export function isHiddenArticleElement(attribute: ArticleAttribute): boolean {
  return hasHiddenArticleAttribute(attribute('hidden'), attribute('aria-hidden')?.toLowerCase()) ||
    attribute('inert') !== undefined ||
    /(?:^|;)\s*(?:display\s*:\s*none\b|visibility\s*:\s*hidden\b)/i.test(attribute('style') ?? '');
}
