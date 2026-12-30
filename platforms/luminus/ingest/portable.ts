/**
 * Sanity Portable Text → plain text and outbound links. Pure, no I/O; never renders HTML.
 *
 * Embedded `internalLink` documents (whole Luminus pages pulled into markDefs) are ignored: they carry
 * other pages' links, not the deal's.
 */

export interface PortableLink {
  url: string;
  /** `button`: a standalone link block (the deal CTA); `inline`: a link mark inside text. */
  kind: 'button' | 'inline';
}

export interface PortableContent {
  text: string;
  links: PortableLink[];
  /** A standalone button linking a file (e.g. a PDF voucher). */
  fileButton: boolean;
}

type Rec = Record<string, unknown>;

const isRecord = (value: unknown): value is Rec =>
  !!value && typeof value === 'object' && !Array.isArray(value);

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200d\u2060\ufeff]/g;

/** One line of text: control characters removed, whitespace (incl. NBSP) collapsed. */
export function cleanLine(value: string): string {
  return value.replace(CONTROL, '').replace(/\s+/g, ' ').trim();
}

const MAX_BLOCKS = 500;
const MAX_LINKS = 50;

function blockText(block: Rec): string[] {
  const children = Array.isArray(block.children) ? block.children : [];
  const raw = children
    .map((child) => (isRecord(child) && typeof child.text === 'string' ? child.text : ''))
    .join('');
  return raw
    .split(/\r\n|\r|\n/)
    .map(cleanLine)
    .filter(Boolean);
}

function externalLink(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 2048 ? value : null;
}

/** Plain text (one line per block/line, list items prefixed with "• ") and external links. */
export function portableContent(value: unknown): PortableContent {
  const out: PortableContent = { text: '', links: [], fileButton: false };
  if (!Array.isArray(value)) return out;
  const lines: string[] = [];
  const addLink = (url: string | null, kind: PortableLink['kind']) => {
    if (url && out.links.length < MAX_LINKS && !out.links.some((l) => l.url === url && l.kind === kind))
      out.links.push({ url, kind });
  };
  for (const block of value.slice(0, MAX_BLOCKS)) {
    if (!isRecord(block)) continue;
    if (block._type === 'link') {
      addLink(externalLink(block.externalLink), 'button');
      if (isRecord(block.fileLink) && (block.fileLink.asset || block.fileLink.fileId)) out.fileButton = true;
      continue;
    }
    if (block._type !== 'block') continue;
    const text = blockText(block);
    const bullet = typeof block.listItem === 'string';
    for (const [i, line] of text.entries()) lines.push(bullet && i === 0 ? `• ${line}` : line);
    const marks = Array.isArray(block.markDefs) ? block.markDefs : [];
    for (const mark of marks) {
      if (isRecord(mark) && mark._type === 'link') addLink(externalLink(mark.externalLink), 'inline');
    }
  }
  out.text = lines.join('\n');
  return out;
}
