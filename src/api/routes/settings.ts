import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

import { config } from '../../config.js';
import { db } from '../../lib/db.js';
import {
  getLabelActions,
  getNotificationSettings,
  NotificationSettingsSchema,
  setLabelActions,
  setNotificationSettings,
} from '../../engine/settings.js';
import { ACTIONS, LabelActionsSchema, LABELS, type LabelActions } from '../../shared/labels.js';
import { requireAdmin, requireAuth } from '../auth.js';

export const settingsRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get('/settings', { schema: { tags: ['settings'] }, preHandler: requireAuth }, async () => {
    const c = config();
    return {
      labelActions: await getLabelActions(),
      notifications: await getNotificationSettings(),
      labels: LABELS,
      actions: ACTIONS,
      providers: {
        llm: c.LLM_PROVIDER,
        llmModel:
          c.LLM_PROVIDER === 'openai'
            ? c.OPENAI_MODEL
            : c.LLM_PROVIDER === 'anthropic'
              ? c.ANTHROPIC_MODEL
              : 'keyword rules',
        crm: c.CRM_PROVIDER,
        mx: c.MX_PROVIDER,
      },
      engine: {
        schedulerIntervalMs: c.SCHEDULER_INTERVAL_MS,
        inboxPollIntervalMs: c.INBOX_POLL_INTERVAL_MS,
        senderConcurrency: c.SENDER_CONCURRENCY,
        senderGlobalConcurrency: c.SENDER_GLOBAL_CONCURRENCY,
        sendLeaseSeconds: c.SEND_LEASE_SECONDS,
      },
      simulator: {
        enabled: c.REPLY_SIMULATOR,
        replyRate: c.REPLY_SIM_REPLY_RATE,
        bounceRate: c.REPLY_SIM_BOUNCE_RATE,
        oooRate: c.REPLY_SIM_OOO_RATE,
      },
      publicApiUrl: c.PUBLIC_API_URL,
    };
  });

  app.put(
    '/settings/label-actions',
    { schema: { tags: ['settings'], body: LabelActionsSchema }, preHandler: requireAdmin },
    async (req) => {
      await setLabelActions(req.body as LabelActions);
      return getLabelActions();
    },
  );

  app.put(
    '/settings/notifications',
    { schema: { tags: ['settings'], body: NotificationSettingsSchema }, preHandler: requireAdmin },
    async (req) => {
      await setNotificationSettings(req.body);
      return getNotificationSettings();
    },
  );

  app.get(
    '/notifications',
    {
      schema: {
        tags: ['settings'],
        querystring: z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) }),
      },
      preHandler: requireAuth,
    },
    async (req) => {
      const [items, unread] = await Promise.all([
        db().notification.findMany({ orderBy: { createdAt: 'desc' }, take: req.query.limit }),
        db().notification.count({ where: { readAt: null } }),
      ]);
      return { items, unread };
    },
  );

  app.post(
    '/notifications/read-all',
    { schema: { tags: ['settings'] }, preHandler: requireAuth },
    async () => {
      const r = await db().notification.updateMany({
        where: { readAt: null },
        data: { readAt: new Date() },
      });
      return { updated: r.count };
    },
  );
};
