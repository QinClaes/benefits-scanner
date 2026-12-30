import { isPlainDate } from '@benefits-scanner/schema';

const MONTHS = [
  'januari',
  'februari',
  'maart',
  'april',
  'mei',
  'juni',
  'juli',
  'augustus',
  'september',
  'oktober',
  'november',
  'december',
];
const DATE = String.raw`(?:\d{1,2}[/.]\d{1,2}[/.]\d{4}|\d{1,2}\s+(?:${MONTHS.join('|')})\s+\d{4})`;
const ORDERING = new RegExp(
  `^(?:Aanbod geldig (?:vanaf|van)|Bestellen kan vanaf)\\s+(${DATE})\\s+(?:tot en met|t\\.e\\.m\\.)\\s+(${DATE})(?=[,.\\s]|$)`,
  'i',
);
const EXPIRY = `(?:De|Je|Jouw)\\s+(?:Aveve-)?(?:voucher|waardebon|cadeaubon)\\s+is\\s+geldig\\s+tot(?:\\s+en\\s+met)?\\s+(${DATE})(?=[,.\\s]|$)`;
const STORE_ONLY = /(?:enkel|alleen)\s+(?:inwisselbaar|geldig)\s+in\s+(?:(?:de\s+)?fysieke|Belgische)\b/i;
const ELIGIBILITY =
  /(?:voorbehouden voor|geschikt vanaf|vanaf je \d+e verjaardag|(?:tussen|van) \d+ en \d+ jaar)/i;

/** Strict Dutch calendar date (d/m/yyyy, d.m.yyyy or "d maand yyyy", 2000–2100); never repaired. */
export function dutchDate(value: string): string | null {
  const text = value.trim().toLowerCase();
  const numeric = /^(\d{1,2})[/.](\d{1,2})[/.](\d{4})$/.exec(text);
  const named = /^(\d{1,2})\s+([a-z]+)\s+(\d{4})$/.exec(text);
  let parts: [string, string, string] | null = null;
  if (numeric) parts = [numeric[3] ?? '', numeric[2] ?? '', numeric[1] ?? ''];
  else if (named && MONTHS.includes(named[2] ?? '')) {
    parts = [named[3] ?? '', String(MONTHS.indexOf(named[2] ?? '') + 1), named[1] ?? ''];
  }
  if (!parts || Number(parts[0]) < 2000 || Number(parts[0]) > 2100) return null;
  const date = parts.map((v) => v.padStart(2, '0')).join('-');
  return isPlainDate(date) ? date : null;
}

export interface FieldText {
  text: string;
}

export interface ConditionFields {
  terms_and_conditions: FieldText;
  delivery_description: FieldText;
}

export interface Claim {
  path: string;
  value: unknown;
  field: string;
  excerpt: string;
}

export interface Conflict {
  path: string;
  field?: string;
  human?: string | null;
  raw?: string;
  wording?: string | null;
  claims?: Claim[];
  reason?: string;
}

export interface Interpretation {
  ordering: { startDate: string | null; endDate: string | null; timeZone: 'Europe/Brussels' };
  redemption: {
    channels: ('in_store' | 'unknown')[];
    countries: string[];
    steps: string[];
    restrictions: string[];
    expiresOn: string | null;
  };
  eligibility: string[];
  type: 'ticket' | 'voucher' | 'other';
  claims: Claim[];
  conflicts: Conflict[];
  reviewReasons: string[];
}

/**
 * Intentionally narrow templates. Missing years, relative/personal dates and malformed source dates
 * stay as text; offset-free operational dates never win over human wording, contradictions are kept.
 */
export function interpretConditions(
  fields: ConditionFields,
  rawDates: Readonly<Record<string, string>> = {},
): Interpretation {
  const claims: Claim[] = [];
  const conflicts: Conflict[] = [];
  const reviewReasons: string[] = [];
  const terms = fields.terms_and_conditions.text;
  const delivery = fields.delivery_description.text;
  const paragraphs = terms
    .split(/\n\s*\n/)
    .map((s) => s.trim())
    .filter((s) => s && s !== 'Voorwaarden');

  const windows: { startDate: string; endDate: string; excerpt: string }[] = [];
  for (const paragraph of paragraphs) {
    const match = ORDERING.exec(paragraph);
    if (!match) continue;
    const startDate = dutchDate(match[1] ?? '');
    const endDate = dutchDate(match[2] ?? '');
    if (startDate && endDate && startDate <= endDate)
      windows.push({ startDate, endDate, excerpt: paragraph });
    else reviewReasons.push('invalid_human_ordering_dates');
  }
  const unique = [...new Map(windows.map((w) => [`${w.startDate}:${w.endDate}`, w])).values()];
  const ordering: Interpretation['ordering'] = {
    startDate: null,
    endDate: null,
    timeZone: 'Europe/Brussels',
  };
  const window = unique.length === 1 ? unique[0] : undefined;
  if (window) {
    ordering.startDate = window.startDate;
    ordering.endDate = window.endDate;
    claims.push({
      path: 'ordering',
      value: { ...ordering },
      field: 'terms_and_conditions',
      excerpt: window.excerpt,
    });
    for (const [field, value] of [
      ['salable_from', ordering.startDate],
      ['salable_until', ordering.endDate],
    ] as const) {
      const raw = rawDates[field];
      if (raw && raw.slice(0, 10) !== value) {
        conflicts.push({
          path: 'ordering',
          human: value,
          field,
          raw,
          reason:
            'Human calendar date differs from offset-free operational field; the latter is not interpreted as an instant.',
        });
      }
    }
  } else
    reviewReasons.push(unique.length ? 'conflicting_human_ordering_dates' : 'ordering_dates_require_review');

  const channels: Interpretation['redemption']['channels'] = ['unknown'];
  const countries: string[] = [];
  const storeOnly = paragraphs.find((p) => STORE_ONLY.test(p));
  if (storeOnly) {
    channels.splice(0, 1, 'in_store');
    if (/Belgische/.test(storeOnly)) countries.push('BE');
    claims.push({
      path: 'redemption.channels',
      value: [...channels],
      field: 'terms_and_conditions',
      excerpt: storeOnly,
    });
  }

  const expiryClaims: Claim[] = [];
  for (const [field, value] of [
    ['terms_and_conditions', terms],
    ['delivery_description', delivery],
  ] as const) {
    for (const match of value.matchAll(new RegExp(EXPIRY, 'gi'))) {
      const date = dutchDate(match[1] ?? '');
      if (date) expiryClaims.push({ path: 'redemption.expiresOn', value: date, field, excerpt: match[0] });
    }
  }
  const expiries = [...new Set(expiryClaims.map((c) => c.value as string))];
  const expiresOn = expiries.length === 1 ? (expiries[0] ?? null) : null;
  if (expiresOn) claims.push(...expiryClaims);
  if (expiries.length > 1) {
    conflicts.push({ path: 'redemption.expiresOn', claims: expiryClaims });
    reviewReasons.push('conflicting_human_redemption_dates');
  }
  const rawExpiry = rawDates.voucher_expiration_date;
  if (rawExpiry) {
    // Midnight on a following date often differs from an inclusive printed expiry, but no
    // undocumented boundary/timezone conversion is assumed here.
    reviewReasons.push('raw_voucher_expiry_requires_review');
    conflicts.push({
      path: 'redemption.expiresOn',
      human: expiresOn,
      field: 'voucher_expiration_date',
      raw: rawExpiry,
      wording: /onbeperkt geldig/i.test(delivery) ? 'onbeperkt geldig' : null,
      reason: 'Operational expiry semantics/timezone unknown; retained separately from human wording.',
    });
  }

  const eligibility = paragraphs.filter((p) => ELIGIBILITY.test(p));
  for (const excerpt of eligibility) {
    claims.push({ path: 'eligibility', value: excerpt, field: 'terms_and_conditions', excerpt });
  }
  // Keep entire terms paragraphs (stock ceilings, exceptions next to a date); extraction never replaces them.
  const restrictions = paragraphs;
  // Delivery is not redemption: an e-voucher never implies online use.
  let type: Interpretation['type'] = /^Levering\s+E-tickets?\b/i.test(delivery)
    ? 'ticket'
    : /^Levering\s+E-voucher\b/i.test(delivery)
      ? 'voucher'
      : 'other';
  if (type === 'ticket' && /\b(?:voucher|cadeaubon|waardebon)/i.test(terms) && !/\btickets?\b/i.test(terms)) {
    conflicts.push({
      path: 'type',
      field: 'delivery_description',
      reason: 'E-ticket delivery label conflicts with voucher wording in the terms.',
    });
    reviewReasons.push('delivery_type_conflict');
    type = 'other';
  }
  if (type !== 'other') {
    claims.push({
      path: 'type',
      value: type,
      field: 'delivery_description',
      excerpt: delivery.split('\n\n').slice(0, 2).join(' · '),
    });
  }
  if (
    restrictions.some((p) => p.length > 2000) ||
    restrictions.length > 50 ||
    eligibility.some((p) => p.length > 1000)
  ) {
    throw new RangeError(
      'Condition paragraph exceeds the offer contract; review without truncating restrictions',
    );
  }
  return {
    ordering,
    redemption: { channels, countries, steps: [], restrictions, expiresOn },
    eligibility,
    type,
    claims,
    conflicts,
    reviewReasons,
  };
}
