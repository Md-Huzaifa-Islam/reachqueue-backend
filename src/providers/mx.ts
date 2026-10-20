import { promises as dns } from 'node:dns';

import { config } from '../config.js';

/** Does the domain accept mail? (MX record, or an A/AAAA record as the RFC 5321 implicit MX.) */
export interface MxProvider {
  hasMx(domain: string): Promise<boolean>;
}

/** Mock: everything is deliverable except `*.invalid.test` / `invalid.test`. */
export class MockMx implements MxProvider {
  async hasMx(domain: string) {
    return !(domain === 'invalid.test' || domain.endsWith('.invalid.test'));
  }
}

export class DnsMx implements MxProvider {
  private readonly cache = new Map<string, boolean>();

  async hasMx(domain: string) {
    const cached = this.cache.get(domain);
    if (cached !== undefined) return cached;
    let ok = false;
    try {
      const mx = await withTimeout(dns.resolveMx(domain), 5_000);
      ok = mx.some((r) => r.exchange && r.exchange !== '.');
    } catch {
      try {
        ok = (await withTimeout(dns.resolve4(domain), 5_000)).length > 0;
      } catch {
        ok = false;
      }
    }
    this.cache.set(domain, ok);
    return ok;
  }
}

const withTimeout = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

export function mxProvider(): MxProvider {
  return config().MX_PROVIDER === 'dns' ? new DnsMx() : new MockMx();
}
