import { canonicalizeUrl, publisherHttpsUrl, type Source } from '@uk-aq-media/core';
import { parse, type DefaultTreeAdapterTypes } from 'parse5';

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;
type ListingSource = Pick<Source, 'source_key' | 'canonical_domain'>;

function attr(element: Element, name: string): string | undefined {
  return element.attrs.find(attribute => attribute.name === name)?.value;
}

function* descendants(root: Node, skipNestedItems = false): Generator<Node> {
  const stack: Array<{ node: Node; root: boolean }> = 'childNodes' in root
    ? root.childNodes.slice().reverse().map(node => ({ node, root: false })) : [];
  while (stack.length) {
    const { node, root: isRoot } = stack.pop()!;
    if (skipNestedItems && !isRoot && 'tagName' in node && isListingItem(node)) continue;
    yield node;
    if ('childNodes' in node) {
      for (let index = node.childNodes.length - 1; index >= 0; index--) {
        stack.push({ node: node.childNodes[index]!, root: false });
      }
    }
  }
}

function isListingItem(element: Element): boolean {
  if (element.tagName === 'article' || element.tagName === 'li') return true;
  return element.tagName === 'div' && (attr(element, 'class') ?? '').split(/\s+/).some(className =>
    /^(?:[a-z0-9]+[-_])*(?:article|news|post|featured)[-_](?:card|item|tile|preview|link)(?:[-_][a-z0-9]+)*$/i
      .test(className));
}

function* imageNodes(root: Node, skipNestedItems = false): Generator<Element> {
  for (const node of descendants(root, skipNestedItems)) {
    if ('tagName' in node && node.tagName === 'img') yield node;
  }
}

function imageCandidates(root: Node, base: string, skipNestedItems = false): string[] {
  const images: string[] = [];
  for (const image of imageNodes(root, skipNestedItems)) {
    const className = attr(image, 'class') ?? '';
    if (attr(image, 'aria-hidden') === 'true' || attr(image, 'role') === 'presentation' ||
        attr(image, 'alt') === '' || /(?:^|[-_\s])(?:avatar|icon|logo|pixel|placeholder|social|sprite)(?:$|[-_\s])/i.test(className)) {
      continue;
    }
    const raw = attr(image, 'data-src') || attr(image, 'data-lazy-src') || attr(image, 'src');
    if (!raw) continue;
    try {
      const url = new URL(raw, base);
      if (url.protocol === 'https:' && url.hostname) images.push(url.href);
    } catch { /* Invalid candidates are not identity evidence. */ }
  }
  return [...new Set(images)];
}

function articleIdentity(raw: string | undefined, base: string, source: ListingSource): string | null {
  if (!raw) return null;
  try {
    const resolved = new URL(raw, base).href;
    const allowed = publisherHttpsUrl(resolved, source);
    return allowed ? canonicalizeUrl(allowed, source) : null;
  } catch { return null; }
}

/** Map exact publisher article identities to a single unambiguous listing image candidate. */
export function extractFirstPartyListingImages(html: string, base: string,
  source: ListingSource): Map<string, string[] | null> {
  const evidence = new Map<string, Array<string[]>>();
  const root = parse(html, { scriptingEnabled: true });
  const walk = (node: Node, parents: Element[]): void => {
    const element = 'tagName' in node ? node : null;
    const chain = element ? [...parents, element] : parents;
    if (element?.tagName === 'a') {
      const identity = articleIdentity(attr(element, 'href'), base, source);
      if (identity) {
        let candidates = imageCandidates(element, base);
        if (!candidates.length) {
          const card = [...parents].reverse().find(isListingItem);
          if (card) {
            const links = [...descendants(card, true)].flatMap(child => 'tagName' in child && child.tagName === 'a'
              ? [articleIdentity(attr(child, 'href'), base, source)].filter((value): value is string => Boolean(value))
              : []);
            if (links.length === 1 && links[0] === identity) {
              candidates = imageCandidates(card, base, true);
            }
          }
        }
        const records = evidence.get(identity) ?? [];
        records.push(candidates);
        evidence.set(identity, records);
      }
    }
    if ('childNodes' in node) for (const child of node.childNodes) walk(child, chain);
  };
  walk(root, []);

  const result = new Map<string, string[] | null>();
  for (const [identity, records] of evidence) {
    const candidates = [...new Set(records.flat())];
    const itemAmbiguous = records.some(record => new Set(record).size > 1);
    result.set(identity, itemAmbiguous || candidates.length > 1 ? null : candidates);
  }
  return result;
}
