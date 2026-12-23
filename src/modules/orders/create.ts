import type pg from 'pg';
import type { ActorRef } from '../../http/actor.js';
import { one, tx } from '../../lib/db.js';
import { badRequest, conflict, forbidden, isUniqueViolation } from '../../lib/errors.js';
import type { LatLng } from '../../lib/geo.js';
import { newDeliveryCode, newId, newOrderCode } from '../../lib/ids.js';
import { toMajorString } from '../../lib/money.js';
import { normalisePhone } from '../../lib/phone.js';
import { addMinutes } from '../../lib/time.js';
import type { Service } from '../calendar/service.js';
import { findByPhone, rememberRecipient } from '../customers/service.js';
import { publish } from '../events/bus.js';
import { placeHold } from '../ledger/holds.js';
import { merchantMain } from '../ledger/wallets.js';
import {
  creditLimitMinor,
  getMerchant,
  settingsOf,
  type MerchantRow,
} from '../merchants/service.js';
import { startCheckout } from '../payments/service.js';
import type { PackageSize } from '../pricing/engine.js';
import { redeemPromotion, validatePromotion } from '../promotions/service.js';
import {
  assertUsable,
  createQuote,
  estimatedMinutes,
  getQuote,
  promoDiscount,
  type QuoteRow,
} from '../quotes/service.js';
import { findZone } from '../zones/service.js';
import { scheduleDispatch } from '../dispatch/schedule.js';
import { recordEvent, transition } from './machine.js';
import type { OrderRow, PaymentMethod } from './types.js';

export interface CreateOrderInput {
  merchantId: string;
  quoteId?: string;
  storeId?: string;
  recipientName: string;
  recipientPhone: string;
  dropoffAddress: string;
  dropoff: LatLng;
  dropoffNote?: string | null;
  packageSize: PackageSize;
  packageNote?: string | null;
  service: Service;
  codMinor: number;
  declaredValueMinor: number;
  paymentMethod?: PaymentMethod;
  deferCheckout?: boolean;
  promoCode?: string;
  scheduledFor?: Date | null;
  merchantReference?: string | null;
}

export interface CreatedOrder {
  order: OrderRow;
  checkoutUrl: string | null;
  discountMinor: number;
}

export async function createOrder(
  input: CreateOrderInput,
  actor: ActorRef,
  createdBy: string | null,
): Promise<CreatedOrder> {
  return tx((db) => createOrderIn(db, input, actor, createdBy));
}

export async function createOrderIn(
  db: pg.PoolClient,
  input: CreateOrderInput,
  actor: ActorRef,
  createdBy: string | null,
): Promise<CreatedOrder> {
  const merchant = await getMerchant(db, input.merchantId);
  assertCanBook(merchant);
  const phone = normalisePhone(input.recipientPhone, merchant.city);
  if (!phone) throw badRequest('invalid_phone', 'The recipient needs a mobile number in your city');
  const known = await findByPhone(db, merchant.id, phone);
  if (known?.blocked_at) {
    throw conflict('recipient_blocked', 'You blocked this customer. Unblock them to send a parcel');
  }

  const quote = await quoteFor(db, input);
  const method: PaymentMethod =
    input.paymentMethod ?? (merchant.billing_mode === 'invoice' ? 'invoice' : 'wallet');
  if (method === 'invoice' && merchant.billing_mode !== 'invoice') {
    throw badRequest('invoice_not_enabled', 'Invoicing is not turned on for your account');
  }

  const customer = await rememberRecipient(db, {
    merchantId: merchant.id,
    name: input.recipientName,
    phone,
    address: input.dropoffAddress,
    lat: input.dropoff.lat,
    lng: input.dropoff.lng,
    note: input.dropoffNote,
  });
  const promo = quote.promo_code
    ? await validatePromotion(db, {
        code: quote.promo_code,
        merchantId: merchant.id,
        city: quote.city,
        totalMinor: quote.total_minor + promoDiscount(quote),
        lock: true,
      })
    : null;
  const discountMinor = promo ? promoDiscount(quote) : 0;
  const order = await insertOrder(db, {
    input,
    quote,
    merchant,
    phone,
    customerId: customer.id,
    method,
    createdBy,
  });
  await db.query('UPDATE quotes SET used_at = now() WHERE id = $1', [quote.id]);
  if (promo) {
    await redeemPromotion(db, {
      promotionId: promo.id,
      merchantId: merchant.id,
      orderId: order.id,
      discountMinor,
    });
  }

  await recordEvent(db, order.id, { type: 'created', actor, data: { via: actor.type } });
  await publish(db, 'order.created', {
    orderId: order.id,
    merchantId: merchant.id,
    data: { code: order.code },
  });

  if (method === 'card' && order.fee_minor > 0) {
    const waiting = await transition(db, order, 'pending_payment', actor);
    const payment = await startCheckout(db, {
      merchant,
      purpose: 'order',
      orderId: order.id,
      amountMinor: order.fee_minor,
      currency: order.currency,
      defer: input.deferCheckout,
    });
    return { order: waiting, checkoutUrl: payment.checkout_url, discountMinor };
  }

  await placeHold(db, merchantMain(merchant.id, order.currency), {
    orderId: order.id,
    amountMinor: order.fee_minor,
    creditMinor: method === 'invoice' ? creditLimitMinor(merchant) : 0,
  });
  return {
    order: await confirmOrder(db, order, actor, settingsOf(merchant).auto_dispatch),
    checkoutUrl: null,
    discountMinor,
  };
}

function assertCanBook(merchant: MerchantRow) {
  if (merchant.status === 'pending') {
    throw forbidden('Your account is being reviewed. You can book once it is approved');
  }
  if (merchant.status === 'suspended')
    throw forbidden('This account is suspended. Contact support');
}

async function quoteFor(db: pg.PoolClient, input: CreateOrderInput): Promise<QuoteRow> {
  if (!input.quoteId) {
    return createQuote(db, {
      merchantId: input.merchantId,
      storeId: input.storeId,
      dropoff: input.dropoff,
      service: input.service,
      size: input.packageSize,
      codMinor: input.codMinor,
      promoCode: input.promoCode,
      scheduledFor: input.scheduledFor,
    });
  }
  const quote = await getQuote(db, input.merchantId, input.quoteId, true);
  assertUsable(quote);
  const quotedCod = quote.lines.some((l) => l.kind === 'cod');
  const moved =
    Math.abs(quote.dropoff_lat - input.dropoff.lat) > 1e-6 ||
    Math.abs(quote.dropoff_lng - input.dropoff.lng) > 1e-6;
  if (
    moved ||
    quote.package_size !== input.packageSize ||
    quote.service !== input.service ||
    quotedCod !== input.codMinor > 0
  ) {
    throw conflict(
      'quote_mismatch',
      'The delivery changed since this price was given. Get a new one',
    );
  }
  return quote;
}

async function insertOrder(
  db: pg.PoolClient,
  args: {
    input: CreateOrderInput;
    quote: QuoteRow;
    merchant: MerchantRow;
    phone: string;
    customerId: string;
    method: PaymentMethod;
    createdBy: string | null;
  },
): Promise<OrderRow> {
  const { input, quote, merchant, phone, customerId, method, createdBy } = args;
  const promisedAt =
    input.scheduledFor ?? addMinutes(new Date(), estimatedMinutes(quote.distance_m));
  const store = await one<LatLng>(db, 'SELECT lat, lng FROM stores WHERE id = $1', [
    quote.store_id,
  ]);
  const [pickupZone, dropoffZone] = await Promise.all([
    findZone(db, quote.city, store!),
    findZone(db, quote.city, input.dropoff),
  ]);
  for (let attempt = 0; ; attempt++) {
    try {
      await db.query('SAVEPOINT new_order');
      return (await one<OrderRow>(
        db,
        `INSERT INTO orders (id, code, merchant_id, store_id, customer_id, city, status, recipient_name,
            recipient_phone, dropoff_address, dropoff_lat, dropoff_lng, dropoff_note, package_size,
            package_note, service, currency, delivery_fee, fee_minor, cod_minor, declared_value_minor,
            payment_method, quote_id, distance_m, merchant_reference, pickup_zone_id, dropoff_zone_id,
            delivery_code, scheduled_for, promised_at, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'quoted', $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18,
            $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30)
         RETURNING *`,
        [
          newId('ord'),
          newOrderCode(),
          merchant.id,
          quote.store_id,
          customerId,
          quote.city,
          input.recipientName,
          phone,
          input.dropoffAddress,
          input.dropoff.lat,
          input.dropoff.lng,
          input.dropoffNote ?? null,
          input.packageSize,
          input.packageNote ?? null,
          input.service,
          quote.currency,
          toMajorString(quote.total_minor),
          quote.total_minor,
          input.codMinor,
          input.declaredValueMinor,
          method,
          quote.id,
          quote.distance_m,
          input.merchantReference ?? null,
          pickupZone?.id ?? null,
          dropoffZone?.id ?? null,
          newDeliveryCode(),
          input.scheduledFor ?? null,
          promisedAt,
          createdBy,
        ],
      ))!;
    } catch (error) {
      await db.query('ROLLBACK TO SAVEPOINT new_order');
      if (!isUniqueViolation(error, 'orders_code_key') || attempt >= 4) throw error;
    }
  }
}

/** The money is secured. Dispatch now, or shortly before the slot for a scheduled delivery. */
export async function confirmOrder(
  db: pg.PoolClient,
  order: OrderRow,
  actor: ActorRef,
  autoDispatch: boolean,
): Promise<OrderRow> {
  const confirmed = await transition(db, order, 'confirmed', actor);
  if (autoDispatch) await scheduleDispatch(db, confirmed);
  return confirmed;
}
