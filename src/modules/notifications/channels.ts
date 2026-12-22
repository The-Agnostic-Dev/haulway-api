import { logger } from '../../lib/logger.js';
import type { NotificationRow } from './service.js';

/** One SMS is 160 characters, or 70 with letters outside the basic alphabet. */
export function smsParts(body: string): number {
  // eslint-disable-next-line no-control-regex
  const basic = /^[\x00-\x7F£€àèéùìòÇØøÅåÆæßÉÄÖÑÜ§äöñü]*$/.test(body);
  const [single, multi] = basic ? [160, 153] : [70, 67];
  return body.length <= single ? 1 : Math.ceil(body.length / multi);
}

/**
 * Every channel is a local outbox for now: rows with status "sent" show on /_dev/outbox. The real
 * senders live in the infrastructure repository and read the same table.
 */
export async function deliverMessage(message: NotificationRow): Promise<void> {
  if (message.channel === 'sms' && !/^\+\d{10,14}$/.test(message.recipient)) {
    throw new Error(`Not a phone number: ${message.recipient}`);
  }
  if (message.channel === 'email' && !message.recipient.includes('@')) {
    throw new Error(`Not an email address: ${message.recipient}`);
  }
  logger.info(
    { id: message.id, channel: message.channel, template: message.template },
    'message sent',
  );
}
