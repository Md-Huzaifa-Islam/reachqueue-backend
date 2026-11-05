import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resetConfig } from '../src/config.js';
import { assertPublicHost, assertPublicUrl, isPublicAddress } from '../src/lib/net-guard.js';
import { postSigned } from '../src/providers/crm.js';

describe('SSRF guard', () => {
  beforeEach(() => {
    process.env.ALLOW_PRIVATE_URLS = 'false';
    resetConfig();
  });
  afterEach(() => {
    process.env.ALLOW_PRIVATE_URLS = 'true';
    resetConfig();
  });

  it('classifies addresses', () => {
    for (const ip of [
      '10.0.0.1',
      '127.0.0.1',
      '172.18.0.5',
      '192.168.1.1',
      '169.254.169.254',
      '0.0.0.0',
      '100.64.0.1',
      '::1',
      'fd00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
    ])
      expect(isPublicAddress(ip), ip).toBe(false);
    for (const ip of ['1.1.1.1', '172.32.0.1', '8.8.8.8', '2606:4700:4700::1111'])
      expect(isPublicAddress(ip), ip).toBe(true);
  });

  it('rejects private hosts and URLs, including names that resolve to loopback', async () => {
    await expect(assertPublicHost('127.0.0.1')).rejects.toThrow('public address');
    await expect(assertPublicHost('localhost')).rejects.toThrow('public address');
    await expect(assertPublicUrl('http://[::1]:4050/x')).rejects.toThrow('public address');
    await expect(assertPublicUrl('not a url')).rejects.toThrow('Invalid URL');
    await expect(assertPublicHost('1.1.1.1')).resolves.toBeUndefined();
  });

  it('webhooks never reach a private address', async () => {
    let called = false;
    const fake = (async () => {
      called = true;
      return new Response('ok');
    }) as typeof fetch;
    await expect(postSigned('http://127.0.0.1:6379/', 'x', {}, fake)).rejects.toThrow(
      'public address',
    );
    expect(called).toBe(false);
  });

  it('can be switched off', async () => {
    process.env.ALLOW_PRIVATE_URLS = 'true';
    resetConfig();
    await expect(assertPublicHost('127.0.0.1')).resolves.toBeUndefined();
  });
});
