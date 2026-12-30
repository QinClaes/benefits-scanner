/** Tiny DOM builders. Text is always set through text nodes; never parses HTML. */

export type Child = Node | string | null | undefined | false;

export interface ElOptions {
  className?: string;
  text?: string;
  attrs?: Record<string, string | undefined>;
  dataset?: Record<string, string>;
}

const BLOCKED_ATTR = /^(?:on|style$|href$|src$|srcdoc$|formaction$)/i;

export function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  options: ElOptions = {},
  children: readonly Child[] = [],
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (options.className) node.className = options.className;
  if (options.attrs) {
    for (const [name, value] of Object.entries(options.attrs)) {
      if (value === undefined) continue;
      if (BLOCKED_ATTR.test(name)) throw new Error(`Attribute not allowed: ${name}`);
      node.setAttribute(name, value);
    }
  }
  if (options.dataset) Object.assign(node.dataset, options.dataset);
  if (options.text !== undefined) node.textContent = options.text;
  append(node, children);
  return node;
}

export function append(parent: Node, children: readonly Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    const doc = parent.ownerDocument ?? (parent as Document);
    parent.appendChild(typeof child === 'string' ? doc.createTextNode(child) : child);
  }
}

export function button(
  doc: Document,
  text: string,
  onClick: (event: MouseEvent) => void,
  options: ElOptions = {},
): HTMLButtonElement {
  const node = el(doc, 'button', { ...options, text, attrs: { type: 'button', ...options.attrs } });
  node.addEventListener('click', onClick);
  return node;
}

const HEX_COLOUR = /^#[0-9a-f]{6}$/i;

/** Platform accent colour (validated) for decorative dots/borders, set via CSSOM — never as text colour. */
export function setAccent(node: HTMLElement, colour: string | undefined): void {
  if (colour && HEX_COLOUR.test(colour)) node.style.setProperty('--accent', colour);
}

export function clear(node: Node): void {
  while (node.firstChild) node.removeChild(node.firstChild);
}
