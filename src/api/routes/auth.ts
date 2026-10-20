import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

import { config } from '../../config.js';
import { db } from '../../lib/db.js';
import {
  checkPassword,
  hashPassword,
  publicUser,
  requireAdmin,
  requireAuth,
  signToken,
} from '../auth.js';
import { HttpError, conflict, notFound } from '../errors.js';

export const authRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/auth/login',
    {
      schema: {
        tags: ['auth'],
        body: z.object({ email: z.string().email(), password: z.string().min(1).max(200) }),
      },
      config: { rateLimit: { max: config().LOGIN_RATE_LIMIT_PER_MINUTE, timeWindow: '1 minute' } },
    },
    async (req) => {
      const user = await db().user.findUnique({ where: { email: req.body.email.toLowerCase() } });
      // Same work and same error whether or not the email exists.
      const ok = await checkPassword(
        req.body.password,
        user?.passwordHash ?? '$2b$10$invalidinvalidinvalidinvalidinvalidinvalidinvalidinv',
      );
      if (!user || !ok)
        throw new HttpError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
      return { token: await signToken(user), user: publicUser(user) };
    },
  );

  app.get('/auth/me', { schema: { tags: ['auth'] }, preHandler: requireAuth }, async (req) =>
    publicUser(req.user!),
  );

  app.get('/users', { schema: { tags: ['users'] }, preHandler: requireAuth }, async () => {
    const users = await db().user.findMany({ orderBy: { createdAt: 'asc' } });
    return users.map(publicUser);
  });

  app.post(
    '/users',
    {
      schema: {
        tags: ['users'],
        body: z.object({
          email: z.string().email(),
          name: z.string().min(1).max(100),
          password: z.string().min(8).max(200),
          role: z.enum(['ADMIN', 'MEMBER']).default('MEMBER'),
        }),
      },
      preHandler: requireAdmin,
    },
    async (req, reply) => {
      const email = req.body.email.toLowerCase();
      if (await db().user.findUnique({ where: { email } }))
        throw conflict('A user with this email already exists');
      const user = await db().user.create({
        data: {
          email,
          name: req.body.name,
          role: req.body.role,
          passwordHash: await hashPassword(req.body.password),
        },
      });
      return reply.status(201).send(publicUser(user));
    },
  );

  app.patch(
    '/users/:id',
    {
      schema: {
        tags: ['users'],
        params: z.object({ id: z.string().uuid() }),
        body: z.object({ role: z.enum(['ADMIN', 'MEMBER']) }),
      },
      preHandler: requireAdmin,
    },
    async (req) => {
      if (req.params.id === req.user!.id)
        throw new HttpError(400, 'BAD_REQUEST', 'You cannot change your own role');
      return publicUser(
        await db().user.update({ where: { id: req.params.id }, data: { role: req.body.role } }),
      );
    },
  );

  app.delete(
    '/users/:id',
    {
      schema: { tags: ['users'], params: z.object({ id: z.string().uuid() }) },
      preHandler: requireAdmin,
    },
    async (req, reply) => {
      if (req.params.id === req.user!.id)
        throw new HttpError(400, 'BAD_REQUEST', 'You cannot delete yourself');
      const n = await db().user.deleteMany({ where: { id: req.params.id } });
      if (!n.count) throw notFound('User');
      return reply.status(204).send();
    },
  );
};
