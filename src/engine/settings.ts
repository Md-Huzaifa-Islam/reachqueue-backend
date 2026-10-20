import { z } from 'zod';

import { db } from '../lib/db.js';
import { DEFAULT_LABEL_ACTIONS, LabelActionsSchema, type LabelActions } from '../shared/labels.js';

export const NotificationSettingsSchema = z.object({
  /** POSTed (signed) for every hot lead; empty = in-app notifications only. */
  webhookUrl: z.string().url().nullable().default(null),
});
export type NotificationSettings = z.infer<typeof NotificationSettingsSchema>;

export async function getLabelActions(): Promise<LabelActions> {
  const row = await db().setting.findUnique({ where: { key: 'labelActions' } });
  const parsed = LabelActionsSchema.safeParse(row?.value);
  return parsed.success ? (parsed.data as LabelActions) : DEFAULT_LABEL_ACTIONS;
}

export async function setLabelActions(value: LabelActions): Promise<void> {
  await db().setting.upsert({
    where: { key: 'labelActions' },
    create: { key: 'labelActions', value },
    update: { value },
  });
}

export async function getNotificationSettings(): Promise<NotificationSettings> {
  const row = await db().setting.findUnique({ where: { key: 'notifications' } });
  const parsed = NotificationSettingsSchema.safeParse(row?.value ?? {});
  return parsed.success ? parsed.data : { webhookUrl: null };
}

export async function setNotificationSettings(value: NotificationSettings): Promise<void> {
  await db().setting.upsert({
    where: { key: 'notifications' },
    create: { key: 'notifications', value },
    update: { value },
  });
}
