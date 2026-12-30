import { safeHttpsUrl } from '@benefits-scanner/schema';
import { type DefaultTreeAdapterTypes, parseFragment } from 'parse5';

type Node = DefaultTreeAdapterTypes.Node;

const OMIT = new Set([
  'script',
  'style',
  'template',
  'noscript',
  'svg',
  'math',
  'iframe',
  'object',
  'embed',
  'canvas',
]);
const BLOCK = new Set([
  'p',
  'div',
  'br',
  'li',
  'h1',
  'h2',
  'h3',
  'h4',
  'section',
  'article',
  'tr',
  'td',
  'ul',
  'ol',
]);
export const MAX_HTML_CHARS = 4 * 1024 * 1024;
const MAX_NODES = 150_000;
const MAX_TEXT = 100_000;
const MAX_LINKS = 500;

export type Attrs = Record<string, string>;
export type Visit = (node: Node, attrs: Attrs, page: number | null) => void;

const tagOf = (node: Node): string | undefined => ('tagName' in node ? node.tagName : undefined);

/**
 * Iterative, inert walk over an HTML fragment. Omitted subtrees (script, style, template, SVG, …) are
 * never visited. `page` is inherited from the nearest `li.page[data-name=<n>]` (In5 magazine pages).
 */
export function walkHtml(html: string, visit: Visit, leave: (node: Node) => void = () => {}): void {
  if (typeof html !== 'string' || html.length > MAX_HTML_CHARS)
    throw new RangeError('HTML exceeds input limit');
  const stack: { node: Node; page: number | null; exiting?: true }[] = [
    { node: parseFragment(html), page: null },
  ];
  let count = 0;
  while (stack.length) {
    if (++count > MAX_NODES) throw new RangeError('HTML exceeds node limit');
    const { node, page: inherited, exiting } = stack.pop() as (typeof stack)[number];
    const tag = tagOf(node);
    if (tag && OMIT.has(tag)) continue;
    if (exiting) {
      leave(node);
      continue;
    }
    const attrs: Attrs = {};
    if ('attrs' in node) for (const { name, value } of node.attrs) attrs[name] = value;
    let page = inherited;
    if (tag === 'li' && (attrs.class ?? '').split(/\s+/).includes('page')) {
      const name = attrs['data-name'] ?? '';
      page = /^\d{1,4}$/.test(name) ? Number(name) || null : null;
    }
    visit(node, attrs, page);
    stack.push({ node, page, exiting: true });
    const children = 'childNodes' in node ? node.childNodes : [];
    for (let i = children.length - 1; i >= 0; i--) stack.push({ node: children[i] as Node, page });
  }
}

/** Resolve a link without repairing it: any non-https scheme (or a malformed one) is rejected. */
export function sourceLink(value: unknown, base: string): string | null {
  if (typeof value !== 'string' || value.length > 4096) return null;
  if (/^[a-z][a-z\d+.-]*:/i.test(value) && !/^https:\/\//i.test(value)) return null;
  try {
    return safeHttpsUrl(new URL(value, base).href);
  } catch {
    return null;
  }
}

export interface Content {
  text: string;
  links: string[];
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** Source HTML → inert decoded plain text (paragraphs separated by blank lines) plus https links. */
export function content(html: string, base = 'https://voordelen.cera.coop/'): Content {
  const parts: string[] = [];
  const links = new Set<string>();
  walkHtml(
    html,
    (node, attrs) => {
      const tag = tagOf(node);
      if (node.nodeName === '#text' && 'value' in node) parts.push(node.value);
      else if (tag && BLOCK.has(tag)) parts.push('\n');
      if (tag === 'a') {
        const url = sourceLink(attrs.href, base);
        if (url) links.add(url);
      }
    },
    (node) => {
      const tag = tagOf(node);
      if (tag && BLOCK.has(tag) && tag !== 'br') parts.push('\n');
    },
  );
  const text = parts
    .join('')
    .replace(CONTROL, '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (text.length > MAX_TEXT || links.size > MAX_LINKS)
    throw new RangeError('Extracted content exceeds limit');
  return { text, links: [...links] };
}
