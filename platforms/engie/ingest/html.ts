/** Inert HTML fragment → decoded text blocks and links (deal descriptions are small CMS fragments). */
import { type DefaultTreeAdapterTypes, parseFragment } from 'parse5';

type Node = DefaultTreeAdapterTypes.Node;

const OMIT = new Set(['script', 'style', 'template', 'noscript', 'svg', 'math', 'iframe', 'object', 'embed']);
const BLOCK = new Set([
  'p',
  'div',
  'li',
  'ul',
  'ol',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'table',
  'tr',
  'td',
]);
const MAX_HTML_CHARS = 200_000;
const MAX_DEPTH = 100;

export interface Block {
  /** `li` for list items, `text` for any other block (paragraphs, divs, loose text). */
  kind: 'li' | 'text';
  /** Decoded text; `<br>` becomes a newline. */
  text: string;
}

export interface Fragment {
  blocks: Block[];
  /** Raw `href` values of `<a>` elements (decoded, unresolved). */
  links: string[];
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u00ad]/g;

export const cleanText = (value: string): string =>
  value
    .replace(CONTROL, '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

const tagOf = (node: Node): string | undefined => ('tagName' in node ? node.tagName : undefined);

export function fragment(html: string): Fragment {
  const blocks: Block[] = [];
  const links: string[] = [];
  if (!html) return { blocks, links };
  if (html.length > MAX_HTML_CHARS) throw new RangeError('HTML fragment too large');
  let buffer: string[] = [];
  const flush = (kind: Block['kind']) => {
    const text = cleanText(buffer.join(''));
    buffer = [];
    if (text) blocks.push({ kind, text });
  };
  const walk = (node: Node, depth: number, inItem: boolean) => {
    if (depth > MAX_DEPTH) return;
    const tag = tagOf(node);
    if (tag && OMIT.has(tag)) return;
    if (node.nodeName === '#text' && 'value' in node) {
      buffer.push(node.value);
      return;
    }
    if (tag === 'br') {
      buffer.push('\n');
      return;
    }
    if (tag === 'a' && 'attrs' in node) {
      const href = node.attrs.find((attr) => attr.name === 'href')?.value;
      if (href) links.push(href.trim());
    }
    const block = tag !== undefined && BLOCK.has(tag);
    const item = tag === 'li';
    // A block inside a list item stays part of that item.
    if (block && !inItem) flush('text');
    const children = 'childNodes' in node ? node.childNodes : [];
    for (const child of children) walk(child, depth + 1, inItem || item);
    if (item && !inItem) flush('li');
    else if (block && !inItem) flush('text');
  };
  for (const child of parseFragment(html).childNodes) walk(child, 0, false);
  flush('text');
  return { blocks, links };
}

/** Decoded plain text of a fragment (blocks separated by blank lines). */
export function plainText(html: string): string {
  return fragment(html)
    .blocks.map((block) => block.text)
    .join('\n\n');
}
