import { seededRandom } from './rng.js';
import { spin } from './spintax.js';

/**
 * Template language: `{{firstName|there}}` inserts a variable with an optional fallback, and
 * spintax `{Hi|Hello}` varies wording. Variables resolve first (and are protected from spintax),
 * then spintax spins with a seeded RNG so the same enrollment + step always renders the same.
 */
export const VARIABLE = /\{\{\s*([a-zA-Z_][\w.]*)\s*(?:\|([^}]*))?\}\}/g;

/** Variables every contact has (plus anything in its `vars`), and sender/system values. */
export const CONTACT_FIELDS = [
  'email',
  'firstName',
  'lastName',
  'fullName',
  'company',
  'domain',
  'title',
];
export const SYSTEM_FIELDS = ['senderName', 'senderFirstName', 'senderEmail', 'unsubscribeUrl'];

export type TemplateContext = Record<string, string | number | boolean | null | undefined>;

export interface RenderResult {
  output: string;
  /** Variables with no value and no fallback (they block launch). */
  missing: string[];
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function render(
  template: string,
  ctx: TemplateContext,
  opts: {
    seed: string;
    html?: boolean;
    /** Preview: show missing variables as `{{name}}` (marked in HTML). */ markMissing?: boolean;
  },
): RenderResult {
  const missing = new Set<string>();
  const values: string[] = [];
  // 1) Replace variables with private-use placeholders so spintax never sees their braces.
  const protectedText = template.replace(VARIABLE, (_m, name: string, fallback?: string) => {
    const raw = ctx[name];
    let value = raw === null || raw === undefined ? '' : String(raw).trim();
    if (!value) {
      if (fallback !== undefined) value = fallback.trim();
      else missing.add(name);
    }
    if (!value && fallback === undefined && opts.markMissing) {
      values.push(
        opts.html ? `<mark title="No value for this contact">{{${name}}}</mark>` : `{{${name}}}`,
      );
      return `\uE000${values.length - 1}\uE001`;
    }
    values.push(opts.html ? escapeHtml(value) : value);
    return `${values.length - 1}`;
  });
  // 2) Spin, then 3) put the values back.
  const spun = spin(protectedText, seededRandom(opts.seed));
  const output = spun.replace(/(\d+)/g, (_m, i: string) => values[Number(i)] ?? '');
  return { output, missing: [...missing] };
}

/** Variable names a template uses (for the editor and launch checks). */
export function variablesIn(template: string): { name: string; fallback?: string }[] {
  return [...template.matchAll(VARIABLE)].map((m) => ({
    name: m[1]!,
    ...(m[2] !== undefined ? { fallback: m[2] } : {}),
  }));
}

/** Builds the render context for a contact and its sending mailbox. */
export function contactContext(
  contact: {
    email: string;
    firstName?: string | null;
    lastName?: string | null;
    company?: string | null;
    domain?: string | null;
    title?: string | null;
    vars?: unknown;
  },
  sender?: { fromName: string; email: string },
  extra: TemplateContext = {},
): TemplateContext {
  const vars =
    contact.vars && typeof contact.vars === 'object' && !Array.isArray(contact.vars)
      ? (contact.vars as Record<string, unknown>)
      : {};
  const flat: TemplateContext = {};
  for (const [k, v] of Object.entries(vars)) {
    if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) flat[k] = v as string;
  }
  const fullName = [contact.firstName, contact.lastName].filter(Boolean).join(' ');
  return {
    ...flat,
    email: contact.email,
    firstName: contact.firstName,
    lastName: contact.lastName,
    fullName,
    company: contact.company,
    domain: contact.domain,
    title: contact.title,
    ...(sender
      ? {
          senderName: sender.fromName,
          senderFirstName: sender.fromName.split(/\s+/)[0],
          senderEmail: sender.email,
        }
      : {}),
    ...extra,
  };
}
