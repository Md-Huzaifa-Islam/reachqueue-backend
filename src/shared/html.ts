/** Small HTML helpers for outgoing email (no DOM needed). */

/** Plain-text alternative for an HTML body. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<a\s[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, text: string) => {
      const t = text.replace(/<[^>]+>/g, '').trim();
      return t && t !== href ? `${t} (${href})` : href;
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|blockquote)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Wraps plain text (no tags) into paragraphs; HTML passes through unchanged. */
export function ensureHtml(body: string): string {
  if (/<[a-z][\s\S]*>/i.test(body)) return body;
  return body
    .split(/\n{2,}/)
    .map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`)
    .join('');
}

/** Rewrites every http(s) link through `wrap(url)` (click tracking). Unsubscribe links are kept. */
export function rewriteLinks(html: string, wrap: (url: string) => string, keep: string[] = []) {
  return html.replace(
    /(<a\s[^>]*href=")(https?:\/\/[^"]+)(")/gi,
    (m, pre: string, url: string, post: string) =>
      keep.some((k) => url.startsWith(k)) ? m : `${pre}${wrap(url.replace(/&amp;/g, '&'))}${post}`,
  );
}

export function quoteText(text: string): string {
  return text
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n');
}
