import bcrypt from 'bcryptjs';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { jwtVerify, SignJWT } from 'jose';
import type { User } from '@prisma/client';

import { config } from '../config.js';
import { db } from '../lib/db.js';
import { HttpError } from './errors.js';

const key = () => new TextEncoder().encode(config().JWT_SECRET);

export async function signToken(user: Pick<User, 'id' | 'role'>): Promise<string> {
  return new SignJWT({ role: user.role })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user.id)
    .setIssuedAt()
    .setExpirationTime('12h')
    .sign(key());
}

export const hashPassword = (p: string) => bcrypt.hash(p, 10);
export const checkPassword = (p: string, hash: string) => bcrypt.compare(p, hash);

export type PublicUser = Pick<User, 'id' | 'email' | 'name' | 'role'>;
export const publicUser = (u: User): PublicUser => ({
  id: u.id,
  email: u.email,
  name: u.name,
  role: u.role,
});

declare module 'fastify' {
  interface FastifyRequest {
    user?: User;
  }
}

/** Bearer JWT → user, reloaded on every request so role changes apply immediately. */
export async function requireAuth(req: FastifyRequest): Promise<void> {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer '))
    throw new HttpError(401, 'UNAUTHENTICATED', 'Sign in required');
  try {
    const { payload } = await jwtVerify(header.slice(7), key(), { algorithms: ['HS256'] });
    const user = payload.sub ? await db().user.findUnique({ where: { id: payload.sub } }) : null;
    if (!user) throw new Error('no user');
    req.user = user;
  } catch {
    throw new HttpError(401, 'UNAUTHENTICATED', 'Session expired or invalid');
  }
}

export async function requireAdmin(req: FastifyRequest, _reply?: FastifyReply): Promise<void> {
  if (!req.user) await requireAuth(req);
  if (req.user?.role !== 'ADMIN') throw new HttpError(403, 'FORBIDDEN', 'Admins only');
}

/** HTTP Basic auth with an admin account (Bull Board is a browser page, not an API client). */
export async function basicAdmin(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const header = req.headers.authorization ?? '';
  if (header.startsWith('Basic ')) {
    const [email, ...rest] = Buffer.from(header.slice(6), 'base64').toString('utf8').split(':');
    const user = email
      ? await db().user.findUnique({ where: { email: email.toLowerCase() } })
      : null;
    if (user && user.role === 'ADMIN' && (await checkPassword(rest.join(':'), user.passwordHash)))
      return;
  }
  reply.header('www-authenticate', 'Basic realm="ReachQueue queues", charset="UTF-8"');
  await reply.status(401).send('Admin sign-in required');
}
