import { versionedArticleImageUrl } from './image-cache-version';
import { sourcePresentationPlaceholderPath, type PresentationImageSelection } from './presentation-image';

export type PublicPreviewSelection = PresentationImageSelection & { id: number };

function publicSelectedImageAllowed(article: Pick<PresentationImageSelection, 'article_image_policy' |
  'source_image_policy' | 'selected_image_type' | 'selected_image_rights_json' |
  'source_retired_at' | 'admission_open'>): boolean {
  if (article.source_retired_at || article.admission_open === 0) return false;
  if (article.selected_image_type === 'publisher_upload') {
    return article.article_image_policy === 'local_copy_permitted' &&
      article.source_image_policy === 'local_copy_permitted';
  }
  if (article.selected_image_type !== 'independent_upload' ||
      article.article_image_policy === 'blocked' || article.source_image_policy === 'blocked') return false;
  try {
    const rights = JSON.parse(article.selected_image_rights_json ?? '') as Record<string, unknown>;
    return (rights.permitted_uses as Record<string, unknown> | undefined)?.public_website === true && rights.credit_required === false;
  } catch { return false; }
}

export function permittedStoredImageUrl(article: PresentationImageSelection): string | null {
  return article.admission_open !== 0 && !article.source_retired_at && !article.selected_image_type && !article.legacy_image_domain_blocked &&
    article.article_image_policy === 'remote_preview' &&
    article.source_image_policy === 'remote_preview' ? article.og_image_url : null;
}

export function currentLocalImageVersion(article: Pick<PresentationImageSelection, 'og_image_url' |
  'article_image_policy' | 'source_image_policy' | 'local_image_source_url' |
  'local_image_content_sha256' | 'selected_image_type' | 'selected_image_content_sha256' |
  'selected_image_rights_json' | 'source_retired_at' | 'admission_open' | 'legacy_image_domain_blocked'>): string | null {
  if (article.admission_open === 0 || article.source_retired_at) return null;
  if (article.selected_image_type) {
    return publicSelectedImageAllowed(article) && article.selected_image_content_sha256
      ? article.selected_image_content_sha256.slice(0, 32) : null;
  }
  return !article.legacy_image_domain_blocked && article.article_image_policy === 'local_copy_permitted' &&
    article.source_image_policy === 'local_copy_permitted' &&
    article.og_image_url !== null && article.local_image_source_url === article.og_image_url &&
    article.local_image_content_sha256
    ? article.local_image_content_sha256.slice(0, 32) : null;
}

/** Ordinary public image URL, independent of subscriber identity. */
export async function publicPreviewImageUrl(origin: string,
  article: PublicPreviewSelection): Promise<string | null> {
  if (article.admission_open === 0 || article.source_retired_at) return null;
  if (article.selected_image_type) {
    const version = currentLocalImageVersion(article);
    if (!version) return null;
    const url = new URL(`/article-images/${article.id}`, origin);
    url.searchParams.set('v', version);
    return url.href;
  }
  const publisherImageUrl = permittedStoredImageUrl(article);
  if (publisherImageUrl) return versionedArticleImageUrl(origin, article.id, publisherImageUrl);
  const localVersion = currentLocalImageVersion(article);
  if (localVersion) {
    const url = new URL(`/article-images/${article.id}`, origin);
    url.searchParams.set('v', localVersion);
    return url.href;
  }
  const placeholderPath = sourcePresentationPlaceholderPath(article);
  return placeholderPath ? new URL(placeholderPath, origin).href : null;
}
