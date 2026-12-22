import { formatMoney, type Currency } from '../../lib/money.js';

export type Channel = 'email' | 'sms' | 'push';

export interface Rendered {
  subject?: string;
  body: string;
}

type Data = Record<string, any>;
type Template = (d: Data) => Rendered;

const money = (d: Data, key = 'amount_minor') =>
  formatMoney(Number(d[key] ?? 0), d.currency as Currency);

const en = {
  password_reset: (d) => ({
    subject: 'Reset your Haulway password',
    body: `Hello ${d.name},\n\nChoose a new password here:\n${d.link}\n\nThe link works for ${d.minutes} minutes. If you did not ask for this, ignore this email.`,
  }),
  member_invite: (d) => ({
    subject: `Join ${d.merchant} on Haulway`,
    body: `You have been invited to ${d.merchant} as ${d.role}.\n\nAccept here:\n${d.link}\n\nThe invitation lasts ${d.days} days.`,
  }),
  merchant_approved: (d) => ({
    subject: 'Your Haulway account is ready',
    body: `Good news: ${d.name} is approved. You can book your first delivery now.`,
  }),
  recipient_booked: (d) => ({
    body: `${d.sender} is sending you a parcel (${d.code}). Follow it: ${d.link}. Your delivery code is ${d.delivery_code}. Give it to the rider only when you have the parcel.`,
  }),
  recipient_on_the_way: (d) => ({
    body: `Your parcel from ${d.sender} is on the way with ${d.rider}. ${d.cod ? `Please have ${d.cod} ready. ` : ''}Follow it: ${d.link}`,
  }),
  recipient_arrived: (d) => ({ body: `Your rider from Haulway is outside with parcel ${d.code}.` }),
  recipient_missed: (d) => ({
    body: `We missed you with parcel ${d.code} from ${d.sender}. We will try again. Questions? ${d.link}`,
  }),
  recipient_delivered: (d) => ({
    body: `Parcel ${d.code} was delivered. How did we do? ${d.link}`,
  }),
  merchant_delivered: (d) => ({
    subject: `${d.code} was delivered`,
    body: `${d.recipient} received ${d.code}.${d.cod ? ` The rider collected ${d.cod}, which goes into your next payout.` : ''}`,
  }),
  merchant_returned: (d) => ({
    subject: `${d.code} is back at your store`,
    body: `We could not deliver ${d.code} to ${d.recipient}. The parcel is back at ${d.store}.`,
  }),
  merchant_failed_attempt: (d) => ({
    subject: `We could not deliver ${d.code}`,
    body: `Attempt ${d.attempt} for ${d.recipient} did not work out: ${d.reason}.`,
  }),
  no_rider_found: (d) => ({
    subject: `No rider found for ${d.code}`,
    body: `We could not find a rider for ${d.code} to ${d.recipient}. Open the delivery to try again or cancel it for free.`,
  }),
  low_balance: (d) => ({
    subject: 'Your Haulway wallet is running low',
    body: `You have ${money(d, 'balance_minor')} left. Top up here so your deliveries keep moving:\n${d.link}`,
  }),
  refund_completed: (d) => ({
    subject: `Refund for ${d.code}`,
    body: `We refunded ${money(d)} to your ${d.destination === 'wallet' ? 'wallet' : 'card'}.`,
  }),
  payout_paid: (d) => ({
    subject: `${money(d)} is on its way to your bank`,
    body: `We sent ${money(d)} to your ${d.bank} account ending ${d.last4}.`,
  }),
  payout_failed: (d) => ({
    subject: 'Your payout did not go through',
    body: `Your bank returned ${money(d)}: ${d.reason}. Check your bank details here:\n${d.link}`,
  }),
  claim_decided: (d) => ({
    subject: `Your claim for ${d.code}`,
    body: d.approved
      ? `We approved ${money(d)} for ${d.code}. It is in your wallet.`
      : `We could not approve your claim for ${d.code}: ${d.note}`,
  }),
  invoice_issued: (d) => ({
    subject: `Invoice ${d.number}`,
    body: `Your invoice for ${d.period} is ${money(d)}, due on ${d.due_on}.\n${d.link}`,
  }),
  invoice_reminder: (d) => ({
    subject: `Invoice ${d.number} is overdue`,
    body: `${money(d)} was due on ${d.due_on}. Pay here:\n${d.link}`,
  }),
  support_reply: (d) => ({
    subject: `Re: ${d.subject} (#${d.number})`,
    body: `${d.body}\n\nReply here: ${d.link}`,
  }),
  document_expiring: (d) => ({
    subject: 'A document is about to expire',
    body: `Hello ${d.name}, your ${d.document} ends on ${d.expires_on}. Upload the new one to keep getting work.`,
  }),
  rider_offer: (d) => ({
    subject: 'New delivery',
    body: `${money(d, 'pay_minor')} to ${d.address}. Pickup is ${(Number(d.distance_m) / 1000).toFixed(1)} km away.`,
  }),
  rider_cancelled: (d) => ({
    subject: 'Delivery cancelled',
    body: `${d.code} was cancelled. You can take another one.`,
  }),
  export_ready: (d) => ({
    subject: 'Your export is ready',
    body: `Download ${d.kind} here:\n${d.link}`,
  }),
} satisfies Record<string, Template>;

export type TemplateName = keyof typeof en;

/** Only what recipients read. Everything else falls back to English. */
const fr: Partial<Record<TemplateName, Template>> = {
  recipient_booked: (d) => ({
    body: `${d.sender} vous envoie un colis (${d.code}). Suivez-le : ${d.link}. Votre code de livraison est ${d.delivery_code}. Donnez-le au livreur seulement quand vous avez le colis.`,
  }),
  recipient_on_the_way: (d) => ({
    body: `Votre colis de ${d.sender} est en route avec ${d.rider}. ${d.cod ? `Merci de préparer ${d.cod}. ` : ''}Suivez-le : ${d.link}`,
  }),
  recipient_arrived: (d) => ({ body: `Votre livreur Haulway est arrivé avec le colis ${d.code}.` }),
  recipient_delivered: (d) => ({ body: `Le colis ${d.code} a été livré. Votre avis ? ${d.link}` }),
};

const sw: Partial<Record<TemplateName, Template>> = {
  recipient_booked: (d) => ({
    body: `${d.sender} amekutumia kifurushi (${d.code}). Kifuatilie: ${d.link}. Nambari yako ya kupokea ni ${d.delivery_code}. Mpe msafirishaji ukishapokea kifurushi.`,
  }),
  recipient_on_the_way: (d) => ({
    body: `Kifurushi chako kutoka ${d.sender} kiko njiani na ${d.rider}. ${d.cod ? `Tafadhali andaa ${d.cod}. ` : ''}Kifuatilie: ${d.link}`,
  }),
  recipient_arrived: (d) => ({ body: `Msafirishaji wa Haulway amefika na kifurushi ${d.code}.` }),
  recipient_delivered: (d) => ({ body: `Kifurushi ${d.code} kimefika. Tupe maoni: ${d.link}` }),
};

const locales: Record<string, Partial<Record<TemplateName, Template>>> = { en, fr, sw };

export function render(name: TemplateName, locale: string, data: Data): Rendered {
  const template = locales[locale]?.[name] ?? en[name];
  if (!template) throw new Error(`Unknown template: ${name}`);
  return template(data);
}
