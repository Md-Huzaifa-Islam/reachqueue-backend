import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

import { config } from '../config.js';

const PRIVATE_V4 = [
  /^0\./,
  /^10\./,
  /^127\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
];

/** False for loopback, private, link-local, CGNAT and unique-local addresses. */
export function isPublicAddress(ip: string): boolean {
  if (isIP(ip) === 4) return !PRIVATE_V4.some((re) => re.test(ip));
  const v6 = ip.toLowerCase();
  return !(
    v6 === '::1' ||
    v6 === '::' ||
    v6.startsWith('fc') ||
    v6.startsWith('fd') ||
    v6.startsWith('fe80') ||
    v6.startsWith('::ffff:')
  );
}

/**
 * Webhook URLs and SMTP/IMAP hosts are set by users, so without this check an admin could make
 * the server reach other containers or the Docker host (SSRF). Every address the host resolves
 * to must be public. `ALLOW_PRIVATE_URLS=true` turns it off (tests, a local mail catcher).
 */
export async function assertPublicHost(host: string): Promise<void> {
  if (config().ALLOW_PRIVATE_URLS) return;
  const bare = host.replace(/^\[|\]$/g, '');
  const addresses = isIP(bare)
    ? [{ address: bare }]
    : await lookup(bare, { all: true }).catch(() => []);
  if (addresses.length === 0 || !addresses.every((a) => isPublicAddress(a.address)))
    throw new Error(`${host} must resolve to a public address`);
}

export async function assertPublicUrl(url: string): Promise<void> {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new Error('Invalid URL');
  }
  await assertPublicHost(host);
}
