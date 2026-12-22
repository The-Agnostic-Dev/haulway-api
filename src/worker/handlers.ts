import { pool } from '../lib/db.js';
import { startDispatch, runRound } from '../modules/dispatch/service.js';
import { processUpload } from '../modules/bulk/service.js';
import { subscribe, type DomainEvent } from '../modules/events/bus.js';
import { runExport } from '../modules/exports/service.js';
import { onJob } from '../modules/jobs/registry.js';
import { dispatchNotification } from '../modules/notifications/service.js';
import { NOTIFICATION_EVENTS, onEvent } from '../modules/notifications/subscriber.js';
import { pollPayment } from '../modules/payments/service.js';
import { onDelivered } from '../modules/referrals/service.js';
import { sendRefund } from '../modules/refunds/service.js';
import { deliver, fanOut } from '../modules/webhooks/service.js';
import { syncLegacyWallet } from '../v1/wallet-sync.js';

let registered = false;

/** The API needs the subscriptions too, because it publishes events. */
export function registerHandlers() {
  if (registered) return;
  registered = true;

  subscribe('notifications', NOTIFICATION_EVENTS);
  subscribe('webhooks', '*');
  subscribe('referrals', ['order.delivered']);
  subscribe('legacy-wallet', [
    'payment.succeeded',
    'order.picked_up',
    'order.cancelled',
    'refund.completed',
    'claim.decided',
  ]);

  onJob<DomainEvent>('event:notifications', (event) => onEvent(event));
  onJob<DomainEvent>('event:webhooks', (event) => fanOut(event));
  onJob<DomainEvent>('event:referrals', (event) => onDelivered(event));
  onJob<DomainEvent>('event:legacy-wallet', (event) => syncLegacyWallet(pool, event.merchantId));

  onJob<{ orderId: string }>('dispatch.start', ({ orderId }) => startDispatch(orderId));
  onJob<{ orderId: string; round: number; startRound?: number }>('dispatch.round', (input) =>
    runRound(input),
  );
  onJob<{ id: string }>('notification.send', ({ id }) => dispatchNotification(id));
  onJob<{ deliveryId: string }>('webhook.deliver', ({ deliveryId }) => deliver(deliveryId));
  onJob<{ paymentId: string; attempt?: number }>('payment.poll', ({ paymentId, attempt }) =>
    pollPayment(paymentId, attempt),
  );
  onJob<{ refundId: string }>('refund.send', ({ refundId }) => sendRefund(refundId));
  onJob<{ uploadId: string }>('bulk.process', ({ uploadId }) => processUpload(uploadId));
  onJob<{ exportId: string }>('export.run', ({ exportId }) => runExport(exportId));
}
