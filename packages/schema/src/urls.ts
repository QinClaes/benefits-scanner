export const MAX_URL_LENGTH = 2048;

export function sameOrigin(candidate: string, trusted: string): boolean {
  try {
    const a = new URL(candidate);
    const b = new URL(trusted);
    return a.origin !== 'null' && a.origin === b.origin;
  } catch {
    return false;
  }
}

/** A clean https URL without credentials or explicit port, optionally restricted to origins. */
export function safeHttpsUrl(candidate: unknown, origins?: readonly string[]): string | null {
  if (typeof candidate !== 'string' || candidate.length > MAX_URL_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  if (origins && !origins.some((origin) => sameOrigin(url.href, origin))) return null;
  return url.href;
}

/** A relative path starting with a single "/" (no scheme, no host, no backslashes, no control chars). */
export function safeRelativePath(candidate: unknown, maxLength = 512): string | null {
  if (typeof candidate !== 'string' || candidate.length > maxLength) return null;
  if (!candidate.startsWith('/') || candidate.startsWith('//')) return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
  if (/[\\\u0000-\u001f\u007f\s]/.test(candidate)) return null;
  if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(candidate.split(/[?#]/)[0] ?? '')) return null;
  try {
    const url = new URL(candidate, 'https://placeholder.invalid');
    if (url.origin !== 'https://placeholder.invalid') return null;
  } catch {
    return null;
  }
  return candidate;
}

/** Build the tenant host from a template like "{tenant}.benefitsatwork.be". */
export function tenantOrigin(
  hostTemplate: string,
  tenant: string,
  pattern: string,
  maxLength = 63,
): string | null {
  if (typeof tenant !== 'string' || tenant.length === 0 || tenant.length > maxLength) return null;
  if (!new RegExp(pattern).test(tenant)) return null;
  if (!/^[a-z0-9-]+$/.test(tenant)) return null;
  const host = hostTemplate.replace('{tenant}', tenant);
  return safeHttpsUrl(`https://${host}/`) ? `https://${host}` : null;
}
