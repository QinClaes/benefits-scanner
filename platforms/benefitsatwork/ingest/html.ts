/** Minimal read-only DOM helpers over parse5's default tree (no selectors engine, no scripts). */
import { type DefaultTreeAdapterTypes, parse } from 'parse5';

export type Element = DefaultTreeAdapterTypes.Element;
export type Node = DefaultTreeAdapterTypes.Node;
export type Document = DefaultTreeAdapterTypes.Document;

export function parseHtml(html: string): Document {
  return parse(html);
}

export function isElement(node: Node): node is Element {
  return 'tagName' in node;
}

function children(node: Node): Node[] {
  const list: Node[] = 'childNodes' in node ? [...node.childNodes] : [];
  if (isElement(node) && node.tagName === 'template' && 'content' in node) {
    list.push(...(node.content as DefaultTreeAdapterTypes.DocumentFragment).childNodes);
  }
  return list;
}

export function attr(el: Element, name: string): string | null {
  for (const a of el.attrs) if (a.name === name) return a.value;
  return null;
}

export function hasClass(el: Element, name: string): boolean {
  const value = attr(el, 'class');
  return value?.split(/\s+/).includes(name) === true;
}

/** Depth-first, document order. `skip` prunes subtrees (their root is not visited either). */
export function findAll(
  root: Node,
  predicate: (el: Element) => boolean,
  skip?: (el: Element) => boolean,
): Element[] {
  const out: Element[] = [];
  const stack: Node[] = children(root).reverse();
  while (stack.length > 0) {
    const node = stack.pop() as Node;
    if (isElement(node)) {
      if (skip?.(node)) continue;
      if (predicate(node)) out.push(node);
    }
    stack.push(...children(node).reverse());
  }
  return out;
}

export function find(root: Node, predicate: (el: Element) => boolean): Element | null {
  return findAll(root, predicate)[0] ?? null;
}

export function byId(root: Node, id: string): Element | null {
  return find(root, (el) => attr(el, 'id') === id);
}

export function parentElement(el: Element): Element | null {
  const parent = el.parentNode;
  return parent && isElement(parent) ? parent : null;
}

const NON_TEXT = new Set(['script', 'style', 'noscript', 'template']);

/** Text content (scripts/styles skipped), whitespace collapsed. `skip` prunes subtrees. */
export function textOf(node: Node, skip?: (el: Element) => boolean): string {
  let out = '';
  const walk = (n: Node): void => {
    if (n.nodeName === '#text') {
      out += (n as DefaultTreeAdapterTypes.TextNode).value;
      return;
    }
    if (isElement(n)) {
      if (NON_TEXT.has(n.tagName) || skip?.(n)) return;
      if (n.tagName === 'br' || n.tagName === 'p' || n.tagName === 'li') out += ' ';
    }
    for (const child of children(n)) walk(child);
  };
  walk(node);
  return collapse(out);
}

/** Only the element's own text nodes (e.g. `<h3>Name<span> - </span></h3>` → "Name"). */
export function ownText(el: Element): string {
  let out = '';
  for (const child of el.childNodes) {
    if (child.nodeName === '#text') out += (child as DefaultTreeAdapterTypes.TextNode).value;
  }
  return collapse(out);
}

export function collapse(value: string): string {
  return value.replace(/[\s\u00a0]+/g, ' ').trim();
}
