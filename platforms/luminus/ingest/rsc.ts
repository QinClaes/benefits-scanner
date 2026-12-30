/**
 * Next.js App Router flight data ("RSC payload") embedded in server-rendered HTML as
 * `self.__next_f.push([1,"…"])` script chunks. Pure, no I/O.
 *
 * The concatenated chunk strings form rows: `<hexId>:<json>\n` or `<hexId>:T<hexByteLength>,<text>`
 * (text rows have no terminator; the length counts UTF-8 bytes). Other row tags (`I`, `HL`, …) are kept
 * as raw strings and ignored by the Luminus parser.
 */

export interface FlightRow {
  id: string;
  /** Raw payload (JSON text for model rows, decoded text for `T` rows). */
  payload: string;
  text: boolean;
}

const MAX_HTML_CHARS = 16 * 1024 * 1024;
const MAX_ROWS = 20_000;
const PUSH = /self\.__next_f\.push\((\[[\s\S]*?\])\)<\/script>/g;

/** The flight stream of a page (type-1 string chunks in document order), or null when absent. */
export function flightStream(html: string): string | null {
  if (typeof html !== 'string' || html.length > MAX_HTML_CHARS) throw new RangeError('HTML exceeds limit');
  const parts: string[] = [];
  for (const match of html.matchAll(PUSH)) {
    let chunk: unknown;
    try {
      chunk = JSON.parse(match[1] as string);
    } catch {
      continue;
    }
    if (Array.isArray(chunk) && chunk[0] === 1 && typeof chunk[1] === 'string') parts.push(chunk[1]);
  }
  return parts.length ? parts.join('') : null;
}

const HEX_ID = /^[0-9a-f]*$/;
const COLON = 0x3a;
const NEWLINE = 0x0a;
const COMMA = 0x2c;
const T = 0x54;

/** Split a flight stream into rows (byte-exact for `T` rows). Malformed tails stop the scan. */
export function flightRows(stream: string): FlightRow[] {
  const bytes = new TextEncoder().encode(stream);
  const decoder = new TextDecoder();
  const rows: FlightRow[] = [];
  let at = 0;
  while (at < bytes.length) {
    if (rows.length >= MAX_ROWS) throw new RangeError('Flight data exceeds row limit');
    const colon = bytes.indexOf(COLON, at);
    if (colon < 0) break;
    const id = decoder.decode(bytes.subarray(at, colon));
    if (!HEX_ID.test(id) || id.length > 8) break;
    if (bytes[colon + 1] === T) {
      const comma = bytes.indexOf(COMMA, colon + 2);
      const hex = comma < 0 ? '' : decoder.decode(bytes.subarray(colon + 2, comma));
      if (!/^[0-9a-f]{1,8}$/.test(hex)) break;
      const end = comma + 1 + Number.parseInt(hex, 16);
      if (end > bytes.length) break;
      rows.push({ id, payload: decoder.decode(bytes.subarray(comma + 1, end)), text: true });
      at = end;
      continue;
    }
    let end = bytes.indexOf(NEWLINE, colon + 1);
    if (end < 0) end = bytes.length;
    rows.push({ id, payload: decoder.decode(bytes.subarray(colon + 1, end)), text: false });
    at = end + 1;
  }
  return rows;
}

/**
 * Resolve flight string escapes in a parsed model value: `"$$x"` → `"$x"`, `"$<id>"` of a text row → its
 * text, `"$undefined"` → undefined. Other references (`$L…`, `$S…`, `$<id>:path`) are left untouched.
 */
export function resolveFlight(value: unknown, texts: ReadonlyMap<string, string>, depth = 0): unknown {
  if (depth > 64) throw new RangeError('Flight data nesting exceeds limit');
  if (typeof value === 'string') {
    if (!value.startsWith('$')) return value;
    if (value.startsWith('$$')) return value.slice(1);
    if (value === '$undefined') return undefined;
    const ref = /^\$([0-9a-f]{1,8})$/.exec(value)?.[1];
    return ref !== undefined && texts.has(ref) ? texts.get(ref) : value;
  }
  if (Array.isArray(value)) return value.map((entry) => resolveFlight(entry, texts, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const resolved = resolveFlight(entry, texts, depth + 1);
      if (resolved !== undefined) out[key] = resolved;
    }
    return out;
  }
  return value;
}

/** Depth-first search for the first object matching `test` (iterative, bounded). */
export function findObject(
  root: unknown,
  test: (value: Record<string, unknown>) => boolean,
  maxNodes = 500_000,
): Record<string, unknown> | null {
  const stack: unknown[] = [root];
  let seen = 0;
  while (stack.length) {
    if (++seen > maxNodes) throw new RangeError('Flight data exceeds node limit');
    const value = stack.pop();
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i--) stack.push(value[i]);
    } else if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      if (test(record)) return record;
      const entries = Object.values(record);
      for (let i = entries.length - 1; i >= 0; i--) stack.push(entries[i]);
    }
  }
  return null;
}
