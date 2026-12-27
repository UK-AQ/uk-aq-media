export type PresentationImageSelection = {
  source_key: string;
  og_image_url: string | null;
  article_image_policy: string;
  source_image_policy: string;
  local_image_source_url?: string | null;
  local_image_content_sha256?: string | null;
  selected_image_type?: 'publisher_upload' | 'independent_upload' | 'protected_clear' | 'identity_invalidated' | 'domain_blocked' | null;
  selected_image_content_sha256?: string | null;
  selected_image_rights_json?: string | null;
  source_retired_at?: string | null;
  admission_open?: number;
  legacy_image_domain_blocked?: number;
};

const SOURCE_PLACEHOLDER_PATHS: Readonly<Record<string, string>> = {
  'communities-against-woodsmoke':
    '/source-images/communities-against-woodsmoke-default.png',
};

/** Selects a first-party presentation fallback, never publisher image metadata. */
export function sourcePresentationPlaceholderPath(
  article: PresentationImageSelection,
): string | null {
  if (article.source_retired_at || article.admission_open === 0 || article.legacy_image_domain_blocked ||
      article.selected_image_type || article.og_image_url !== null ||
      article.article_image_policy !== 'remote_preview' ||
      article.source_image_policy !== 'remote_preview') return null;
  return SOURCE_PLACEHOLDER_PATHS[article.source_key] ?? null;
}

export function hasPermittedPresentationImage(
  article: PresentationImageSelection,
): boolean {
  if (article.source_retired_at || article.admission_open === 0) return false;
  if (article.selected_image_type) {
    if (article.selected_image_type === 'publisher_upload') {
      return article.article_image_policy === 'local_copy_permitted' &&
        article.source_image_policy === 'local_copy_permitted' &&
        Boolean(article.selected_image_content_sha256);
    }
    if (article.selected_image_type === 'independent_upload') {
      if (article.article_image_policy === 'blocked' || article.source_image_policy === 'blocked' ||
          !article.selected_image_content_sha256) return false;
      try {
        const rights = JSON.parse(article.selected_image_rights_json ?? '');
        return rights.permitted_uses?.dashboard === true;
      } catch { return false; }
    }
    return false;
  }
  if (article.legacy_image_domain_blocked) return false;
  const remotePublisherImage = article.og_image_url !== null &&
    article.article_image_policy === 'remote_preview' &&
    article.source_image_policy === 'remote_preview';
  const localPublisherImage = article.og_image_url !== null &&
    article.article_image_policy === 'local_copy_permitted' &&
    article.source_image_policy === 'local_copy_permitted' &&
    article.local_image_source_url === article.og_image_url &&
    Boolean(article.local_image_content_sha256);
  return remotePublisherImage || localPublisherImage ||
    sourcePresentationPlaceholderPath(article) !== null;
}
