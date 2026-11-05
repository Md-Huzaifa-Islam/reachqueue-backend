import { createHmac } from 'node:crypto';

import { config } from '../config.js';
import { assertPublicUrl } from '../lib/net-guard.js';

/** A hot lead pushed to the CRM. */
export interface LeadPayload {
  email: string;
  firstName?: string | null;
  lastName?: string | null;
  company?: string | null;
  title?: string | null;
  label: string;
  summary?: string | null;
  replyText: string;
  campaign?: string | null;
  replyId: string;
  receivedAt: string;
}

export interface CrmResult {
  externalId?: string;
  detail?: unknown;
}

export interface CrmProvider {
  readonly name: string;
  pushLead(lead: LeadPayload): Promise<CrmResult>;
}

/** Records the push in the Delivery log only (demo default). */
export class MockCrm implements CrmProvider {
  readonly name = 'mock';
  async pushLead(lead: LeadPayload) {
    return { externalId: `mock-${lead.replyId.slice(0, 8)}`, detail: { stored: true } };
  }
}

export function signBody(body: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

/** POSTs JSON to any URL, signed with `X-ReachQueue-Signature` (HMAC-SHA256 of the body). */
export async function postSigned(
  url: string,
  event: string,
  data: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<{ status: number; body: string }> {
  await assertPublicUrl(url);
  const body = JSON.stringify({ event, data, sentAt: new Date().toISOString() });
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': 'ReachQueue-Webhooks/1.0',
      'x-reachqueue-event': event,
      'x-reachqueue-signature': signBody(body, config().WEBHOOK_SIGNING_SECRET),
    },
    body,
    // A redirect could point at a private address the check above never saw.
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
  const text = (await res.text()).slice(0, 1000);
  if (!res.ok) throw new Error(`Webhook ${res.status}: ${text.slice(0, 200)}`);
  return { status: res.status, body: text };
}

export class WebhookCrm implements CrmProvider {
  readonly name = 'webhook';
  constructor(
    private readonly url: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}
  async pushLead(lead: LeadPayload) {
    const r = await postSigned(this.url, 'lead.hot', lead, this.fetchImpl);
    return { detail: r };
  }
}

/**
 * HubSpot: upsert the contact by email (batch upsert with `idProperty=email`), then attach a
 * note with the reply and its classification.
 */
export class HubSpotCrm implements CrmProvider {
  readonly name = 'hubspot';
  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async call(path: string, body: unknown) {
    const res = await this.fetchImpl(`https://api.hubapi.com${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new Error(`HubSpot ${res.status}: ${JSON.stringify(json).slice(0, 300)}`);
    return json;
  }

  async pushLead(lead: LeadPayload) {
    const upsert = (await this.call('/crm/v3/objects/contacts/batch/upsert', {
      inputs: [
        {
          idProperty: 'email',
          id: lead.email,
          properties: {
            email: lead.email,
            ...(lead.firstName ? { firstname: lead.firstName } : {}),
            ...(lead.lastName ? { lastname: lead.lastName } : {}),
            ...(lead.company ? { company: lead.company } : {}),
            ...(lead.title ? { jobtitle: lead.title } : {}),
            hs_lead_status: 'IN_PROGRESS',
          },
        },
      ],
    })) as { results?: { id: string }[] };
    const contactId = upsert.results?.[0]?.id;
    if (contactId) {
      await this.call('/crm/v3/objects/notes', {
        properties: {
          hs_timestamp: lead.receivedAt,
          hs_note_body: `ReachQueue: ${lead.label} reply${lead.campaign ? ` to "${lead.campaign}"` : ''}.\n${lead.summary ?? ''}\n\n${lead.replyText.slice(0, 3000)}`,
        },
        associations: [
          {
            to: { id: contactId },
            types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 202 }],
          },
        ],
      });
    }
    return { ...(contactId ? { externalId: contactId } : {}), detail: { contactId } };
  }
}

let override: CrmProvider | undefined;

export function crm(): CrmProvider {
  if (override) return override;
  const c = config();
  if (c.CRM_PROVIDER === 'hubspot') return new HubSpotCrm(c.HUBSPOT_TOKEN!);
  if (c.CRM_PROVIDER === 'webhook') return new WebhookCrm(c.CRM_WEBHOOK_URL!);
  return new MockCrm();
}

export function setCrm(p: CrmProvider | undefined): void {
  override = p;
}
