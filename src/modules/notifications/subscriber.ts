import { config } from '../../lib/config.js';
import { one, tx, type Db } from '../../lib/db.js';
import { formatMoney } from '../../lib/money.js';
import type { DomainEvent, EventType } from '../events/bus.js';
import { getMerchant, settingsOf } from '../merchants/service.js';
import type { OrderRow } from '../orders/types.js';
import { notifyRider } from '../riders/push.js';
import { preferences, sendNotification, type PreferenceEvent } from './service.js';
import type { TemplateName } from './templates.js';

export const NOTIFICATION_EVENTS: EventType[] = [
  'order.confirmed',
  'order.in_transit',
  'order.arrived_dropoff',
  'order.delivered',
  'order.failed_attempt',
  'order.returned',
  'order.cancelled',
  'refund.completed',
  'payout.paid',
  'payout.failed',
  'claim.decided',
  'merchant.approved',
];

const trackingLink = (code: string) => `${config.PUBLIC_WEB_URL}/t/${code}`;

type OrderInfo = OrderRow & {
  store_name: string;
  merchant_name: string;
  rider_name: string | null;
};

const orderInfo = (db: Db, id: string) =>
  one<OrderInfo>(
    db,
    `SELECT o.*, s.name AS store_name, m.name AS merchant_name, u.full_name AS rider_name
       FROM orders o JOIN stores s ON s.id = o.store_id JOIN merchants m ON m.id = o.merchant_id
       LEFT JOIN riders r ON r.id = o.rider_id LEFT JOIN users u ON u.id = r.user_id WHERE o.id = $1`,
    [id],
  );

const RECIPIENT: Partial<Record<EventType, TemplateName>> = {
  'order.confirmed': 'recipient_booked',
  'order.in_transit': 'recipient_on_the_way',
  'order.arrived_dropoff': 'recipient_arrived',
  'order.failed_attempt': 'recipient_missed',
  'order.delivered': 'recipient_delivered',
};

const MERCHANT: Partial<Record<EventType, [TemplateName, PreferenceEvent]>> = {
  'order.delivered': ['merchant_delivered', 'delivered'],
  'order.returned': ['merchant_returned', 'returned'],
  'order.failed_attempt': ['merchant_failed_attempt', 'failed_attempt'],
};

const REASONS: Record<string, string> = {
  no_answer: 'nobody answered',
  wrong_address: 'the address was wrong',
  refused: 'the parcel was refused',
  no_cash: 'the cash was not ready',
  closed: 'the place was closed',
  other: 'see the notes on the delivery',
};

export async function onEvent(event: DomainEvent) {
  await tx(async (db) => {
    if (event.type.startsWith('order.')) await onOrderEvent(db, event);
    else await onMerchantEvent(db, event);
  });
}

async function onOrderEvent(db: Db, event: DomainEvent) {
  const order = await orderInfo(db, event.orderId!);
  if (!order) return;
  const merchant = await getMerchant(db, order.merchant_id);
  const cod = order.cod_minor > 0 ? formatMoney(order.cod_minor, order.currency) : null;
  const common = {
    code: order.code,
    sender: order.merchant_name,
    store: order.store_name,
    recipient: order.recipient_name,
    rider: order.rider_name?.split(' ')[0] ?? 'your rider',
    link: trackingLink(order.code),
    cod,
  };

  const recipientTemplate = RECIPIENT[event.type];
  if (recipientTemplate && settingsOf(merchant).sms_recipient) {
    await sendNotification(db, {
      channel: 'sms',
      template: recipientTemplate,
      recipient: order.recipient_phone,
      orderId: order.id,
      locale: merchant.locale,
      dedupeKey: `${order.id}:${event.type}:${order.attempts}:recipient`,
      data: { ...common, delivery_code: order.delivery_code },
    });
  }

  const forMerchant = MERCHANT[event.type];
  if (forMerchant) {
    const [template, preference] = forMerchant;
    if ((await preferences(db, merchant.id))[preference]) {
      await sendNotification(db, {
        channel: 'email',
        template,
        recipient: merchant.contact_email,
        orderId: order.id,
        locale: merchant.locale,
        dedupeKey: `${event.id}:merchant`,
        data: {
          ...common,
          attempt: event.data.attempt,
          reason: REASONS[String(event.data.reason)] ?? event.data.reason,
        },
      });
    }
  }

  if (event.type === 'order.cancelled' && event.riderId) {
    await notifyRider(db, event.riderId, 'rider_cancelled', {
      order,
      dedupeKey: `${event.id}:rider`,
    });
  }
}

async function onMerchantEvent(db: Db, event: DomainEvent) {
  if (event.riderId && event.type.startsWith('payout.')) {
    await notifyRider(
      db,
      event.riderId,
      event.type === 'payout.paid' ? 'payout_paid' : 'payout_failed',
      {
        dedupeKey: `${event.id}:rider`,
        data: { ...event.data, link: `${config.PUBLIC_WEB_URL}/rider-app` },
      },
    );
    return;
  }
  if (!event.merchantId) return;
  const merchant = await getMerchant(db, event.merchantId);
  const wants = await preferences(db, merchant.id);
  const map: Partial<Record<EventType, [TemplateName, boolean]>> = {
    'refund.completed': ['refund_completed', true],
    'payout.paid': ['payout_paid', wants.payout],
    'payout.failed': ['payout_failed', true],
    'claim.decided': ['claim_decided', true],
    'merchant.approved': ['merchant_approved', true],
  };
  const [template, wanted] = map[event.type] ?? [];
  if (!template || !wanted) return;
  await sendNotification(db, {
    channel: 'email',
    template,
    recipient: merchant.contact_email,
    locale: merchant.locale,
    dedupeKey: `${event.id}:merchant`,
    data: { ...event.data, link: `${config.PUBLIC_WEB_URL}/m/bank` },
  });
}
