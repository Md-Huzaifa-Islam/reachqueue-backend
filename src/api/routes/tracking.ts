import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

import { enqueueTrackingEvent, readToken, unsubscribeByToken } from '../../engine/tracking.js';

const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

const page = (
  title: string,
  body: string,
) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;max-width:28rem;margin:15vh auto;padding:0 1rem;color:#1f2430}button{font:inherit;padding:.6rem 1.2rem;border-radius:.5rem;border:0;background:#3654c9;color:#fff;cursor:pointer}p{color:#555;line-height:1.5}</style></head><body>${body}</body></html>`;

/**
 * Public tracking endpoints. They verify the HMAC token and enqueue; nothing slow happens in the
 * request. Tampered tokens are rejected (no pixel, no redirect: no open redirect).
 */
export const trackingRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/t/o/:token',
    { schema: { tags: ['tracking'], params: z.object({ token: z.string().max(2000) }) } },
    async (req, reply) => {
      const p = readToken(req.params.token);
      if (!p || p.k !== 'o') return reply.status(404).send();
      await enqueueTrackingEvent('OPEN', p.s, {
        ua: req.headers['user-agent']?.slice(0, 200) ?? null,
      });
      return reply
        .header('content-type', 'image/gif')
        .header('cache-control', 'no-store, no-cache, must-revalidate, private')
        .send(PIXEL);
    },
  );

  app.get(
    '/t/c/:token',
    { schema: { tags: ['tracking'], params: z.object({ token: z.string().max(4000) }) } },
    async (req, reply) => {
      const p = readToken(req.params.token);
      if (!p || p.k !== 'c')
        return reply
          .status(400)
          .send({ error: { code: 'INVALID_TOKEN', message: 'Invalid or tampered link' } });
      await enqueueTrackingEvent('CLICK', p.s, {
        url: p.u,
        ua: req.headers['user-agent']?.slice(0, 200) ?? null,
      });
      return reply.redirect(p.u, 302);
    },
  );

  app.get(
    '/u/:token',
    { schema: { tags: ['tracking'], params: z.object({ token: z.string().max(2000) }) } },
    async (req, reply) => {
      const p = readToken(req.params.token);
      reply.header('content-type', 'text/html; charset=utf-8');
      if (!p || p.k !== 'u')
        return reply
          .status(400)
          .send(
            page('Invalid link', '<h1>Invalid link</h1><p>This unsubscribe link is not valid.</p>'),
          );
      return reply.send(
        page(
          'Unsubscribe',
          `<h1>Unsubscribe?</h1><p>You won't receive any more emails from us.</p><form method="post"><button type="submit">Unsubscribe</button></form>`,
        ),
      );
    },
  );

  /** Both the confirmation form and RFC 8058 one-click (`List-Unsubscribe=One-Click`) post here. */
  app.post(
    '/u/:token',
    { schema: { tags: ['tracking'], params: z.object({ token: z.string().max(2000) }) } },
    async (req, reply) => {
      const oneClick =
        typeof req.body === 'object' &&
        req.body !== null &&
        'List-Unsubscribe' in (req.body as Record<string, unknown>);
      const done = await unsubscribeByToken(req.params.token, oneClick ? 'one-click' : 'link');
      reply.header('content-type', 'text/html; charset=utf-8');
      if (!done)
        return reply
          .status(400)
          .send(
            page('Invalid link', '<h1>Invalid link</h1><p>This unsubscribe link is not valid.</p>'),
          );
      return reply.send(
        page(
          'Unsubscribed',
          `<h1>You're unsubscribed</h1><p>${done.email} will not receive further emails.</p>`,
        ),
      );
    },
  );
};
