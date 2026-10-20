import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

import { config } from '../config.js';

/** AES-256-GCM for mailbox credentials at rest. Format: v1.<iv>.<tag>.<ciphertext> (base64url). */
const key = () => Buffer.from(config().CREDENTIALS_KEY, 'base64');

export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', ...[iv, cipher.getAuthTag(), data].map((b) => b.toString('base64url'))].join('.');
}

export function decrypt(token: string): string {
  const [version, ...parts] = token.split('.');
  const [iv, tag, data] = parts.map((p) => Buffer.from(p, 'base64url'));
  if (version !== 'v1' || !iv || !tag || !data) throw new Error('Malformed ciphertext');
  const decipher = createDecipheriv('aes-256-gcm', key(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

export function encryptJson(value: unknown): string {
  return encrypt(JSON.stringify(value));
}

export function decryptJson<T>(token: string): T {
  return JSON.parse(decrypt(token)) as T;
}
