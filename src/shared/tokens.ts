import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Signed tracking tokens: base64url(JSON payload) + "." + base64url(HMAC-SHA256 truncated to
 * 128 bits). Payloads carry the send attempt id (and the target URL for clicks), so a tampered
 * id or a redirect to an arbitrary URL fails verification.
 */
export type TokenPayload =
  | { k: 'o'; s: string } // open pixel
  | { k: 'c'; s: string; u: string } // click redirect
  | { k: 'u'; s: string }; // unsubscribe

const mac = (secret: string, data: string) =>
  createHmac('sha256', secret).update(data).digest().subarray(0, 16);

export function signToken(payload: TokenPayload, secret: string): string {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${data}.${mac(secret, data).toString('base64url')}`;
}

export function verifyToken(token: string, secret: string): TokenPayload | null {
  const [data, sig, extra] = token.split('.');
  if (!data || !sig || extra !== undefined) return null;
  const expected = mac(secret, data);
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(data, 'base64url').toString('utf8')) as TokenPayload;
    if (typeof p?.s !== 'string' || !['o', 'c', 'u'].includes(p.k)) return null;
    if (p.k === 'c' && (typeof p.u !== 'string' || !/^https?:\/\//i.test(p.u))) return null;
    return p;
  } catch {
    return null;
  }
}
