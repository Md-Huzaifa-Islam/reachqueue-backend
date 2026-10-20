import { z } from 'zod';

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'use HH:MM');

/** Campaign settings stored in `Campaign.settings` (jsonb). Every field has a default. */
export const CampaignSettingsSchema = z.object({
  stopOnReply: z.boolean().default(true),
  stopOnCompanyReply: z.boolean().default(false),
  trackOpens: z.boolean().default(true),
  trackClicks: z.boolean().default(true),
  /** Campaign schedule, in the campaign's `scheduleTz`; mailbox windows apply as well. */
  schedule: z
    .object({
      days: z.array(z.number().int().min(1).max(7)).max(7).default([1, 2, 3, 4, 5]),
      start: hhmm.default('08:00'),
      end: hhmm.default('18:00'),
    })
    .default({ days: [1, 2, 3, 4, 5], start: '08:00', end: '18:00' }),
});
export type CampaignSettings = z.infer<typeof CampaignSettingsSchema>;

export function parseSettings(value: unknown): CampaignSettings {
  const r = CampaignSettingsSchema.safeParse(value ?? {});
  return r.success ? r.data : CampaignSettingsSchema.parse({});
}
