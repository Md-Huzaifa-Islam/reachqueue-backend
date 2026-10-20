import { db } from '../lib/db.js';
import { now } from '../lib/clock.js';
import { crm, postSigned, type LeadPayload } from '../providers/crm.js';

/** Webhooks worker: CRM pushes and notification webhooks, retried with backoff by BullMQ. */
export async function processDelivery(
  deliveryId: string,
  final = true,
): Promise<'delivered' | 'skipped' | 'failed'> {
  const d = await db().delivery.findUnique({ where: { id: deliveryId } });
  if (!d || d.status === 'DELIVERED') return 'skipped';
  try {
    let response: unknown;
    let provider = d.provider;
    if (d.kind === 'CRM') {
      const p = crm();
      provider = p.name;
      response = await p.pushLead(d.payload as unknown as LeadPayload);
    } else {
      response = await postSigned(d.target!, 'reply.hot', d.payload);
    }
    await db().delivery.update({
      where: { id: d.id },
      data: {
        status: 'DELIVERED',
        provider,
        attempts: { increment: 1 },
        response: response as object,
        deliveredAt: now(),
        lastError: null,
      },
    });
    return 'delivered';
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await db().delivery.update({
      where: { id: d.id },
      data: {
        attempts: { increment: 1 },
        lastError: message.slice(0, 500),
        ...(final ? { status: 'FAILED' } : {}),
      },
    });
    if (!final) throw err;
    return 'failed';
  }
}
