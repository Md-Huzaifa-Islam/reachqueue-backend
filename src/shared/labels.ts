import { z } from 'zod';

export const LABELS = [
  'INTERESTED',
  'MEETING_REQUEST',
  'NOT_NOW',
  'NOT_INTERESTED',
  'UNSUBSCRIBE',
  'OUT_OF_OFFICE',
  'WRONG_PERSON',
  'OTHER',
] as const;
export type Label = (typeof LABELS)[number];
export const POSITIVE_LABELS: Label[] = ['INTERESTED', 'MEETING_REQUEST'];

/** The classifier's strict output contract. */
export const ClassificationSchema = z
  .object({
    label: z.enum(LABELS),
    confidence: z.number().min(0).max(1),
    summary: z.string().trim().min(1).max(500),
    suggestedReply: z.string().trim().max(2000),
  })
  .strict();
export type Classification = z.infer<typeof ClassificationSchema>;

/** What happens after a reply gets a label (configurable in Settings). */
export const ACTIONS = ['crm', 'notify', 'hot', 'suppress', 'pause_ooo'] as const;
export type LabelAction = (typeof ACTIONS)[number];
export type LabelActions = Record<Label, LabelAction[]>;

export const DEFAULT_LABEL_ACTIONS: LabelActions = {
  INTERESTED: ['crm', 'notify', 'hot'],
  MEETING_REQUEST: ['crm', 'notify', 'hot'],
  NOT_NOW: [],
  NOT_INTERESTED: [],
  UNSUBSCRIBE: ['suppress'],
  OUT_OF_OFFICE: ['pause_ooo'],
  WRONG_PERSON: [],
  OTHER: [],
};

export const LabelActionsSchema = z.object(
  Object.fromEntries(LABELS.map((l) => [l, z.array(z.enum(ACTIONS)).max(5)])) as Record<
    Label,
    z.ZodArray<z.ZodEnum<{ [K in LabelAction]: K }>>
  >,
);
