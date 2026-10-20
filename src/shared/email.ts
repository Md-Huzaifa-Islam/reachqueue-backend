/** Address helpers: syntax validation, normalisation, domains. */

// Practical RFC 5322 subset: dot-atom local part, at least one dot in the domain, TLD ≥ 2 letters.
const EMAIL =
  /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isValidEmailSyntax(email: string): boolean {
  return email.length <= 254 && EMAIL.test(email);
}

export function domainOf(email: string): string {
  return email.slice(email.lastIndexOf('@') + 1).toLowerCase();
}

/** Consumer mail domains: "stop on company reply" never applies to these. */
export const FREE_MAIL = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'icloud.com',
  'me.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'gmx.com',
  'gmx.de',
  'yandex.com',
  'mail.com',
  'zoho.com',
]);

/** "Jane Doe <jane@x.com>" → { name, email } */
export function parseAddress(value: string): { email: string; name?: string } {
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(value);
  if (m) return { email: normalizeEmail(m[2]!), ...(m[1]!.trim() ? { name: m[1]!.trim() } : {}) };
  return { email: normalizeEmail(value) };
}
