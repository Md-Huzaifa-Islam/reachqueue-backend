/**
 * Spintax: `{Hi|Hello|Hey}` picks one option; groups nest (`{Hi {there|friend}|Hello}`).
 * Braces without a `|` are left untouched, and `{{variables}}` must be protected by the caller
 * (see template.ts) before spinning.
 */
const INNERMOST = /\{([^{}]*\|[^{}]*)\}/;

export function spin(text: string, rand: () => number): string {
  let out = text;
  // Each pass resolves one innermost group; bounded so malformed input can't loop forever.
  for (let i = 0; i < 10_000; i++) {
    const m = INNERMOST.exec(out);
    if (!m) break;
    const options = m[1]!.split('|');
    const pick = options[Math.floor(rand() * options.length)] ?? '';
    out = out.slice(0, m.index) + pick + out.slice(m.index + m[0].length);
  }
  return out;
}

/** Every distinct option count, for the editor ("3 × 2 = 6 variations"). */
export function countVariations(text: string): number {
  let total = 1;
  let out = text;
  for (let i = 0; i < 10_000; i++) {
    const m = INNERMOST.exec(out);
    if (!m) break;
    total *= m[1]!.split('|').length;
    out = out.slice(0, m.index) + 'x' + out.slice(m.index + m[0].length);
  }
  return total;
}
