/** Inline SVG brand mark built with DOM APIs (tag outline with a check). Shared by toast, popup and options. */
const SVG_NS = 'http://www.w3.org/2000/svg';

export const MARK_TAG_PATH =
  'M3 5.5A2.5 2.5 0 0 1 5.5 3h6.1a2.5 2.5 0 0 1 1.77.73l7.4 7.4a2.5 2.5 0 0 1 0 3.54l-6.1 6.1a2.5 2.5 0 0 1-3.54 0l-7.4-7.4A2.5 2.5 0 0 1 3 11.6Z';
export const MARK_CHECK_PATH = 'M8.6 12.4l2.5 2.5 4.6-5';

export function brandMark(doc: Document, className = 'mark'): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', className);
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const tag = doc.createElementNS(SVG_NS, 'path');
  tag.setAttribute('d', MARK_TAG_PATH);
  tag.setAttribute('class', 'mark-bg');
  const check = doc.createElementNS(SVG_NS, 'path');
  check.setAttribute('d', MARK_CHECK_PATH);
  check.setAttribute('class', 'mark-fg');
  svg.append(tag, check);
  return svg;
}
