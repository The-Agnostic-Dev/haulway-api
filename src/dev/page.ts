import { formatMoney, type Currency } from '../lib/money.js';

const escape = (text: string) =>
  text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

const layout = (title: string, body: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${escape(title)}</title>
<style>
body { font: 16px/1.5 system-ui, sans-serif; margin: 48px auto; max-width: 720px; padding: 0 16px; color: #1c2321 }
a.button { display: inline-block; padding: 10px 18px; border-radius: 6px; background: #12664f; color: #fff; text-decoration: none; margin-right: 8px }
a.quiet { background: #e6e9e8; color: #1c2321 }
table { border-collapse: collapse; width: 100% } td, th { text-align: left; padding: 8px; border-bottom: 1px solid #dfe4e2; vertical-align: top }
pre { white-space: pre-wrap; margin: 0; font: inherit }
</style></head><body>${body}</body></html>`;

export const checkoutPage = (input: {
  title: string;
  amountMinor: number;
  currency: string;
  action: string;
}) =>
  layout(
    input.title,
    `<h1>${escape(input.title)}</h1><p>Pay ${formatMoney(input.amountMinor, input.currency as Currency)}</p>
     <p><a class="button" href="${input.action}/pay">Pay now</a><a class="button quiet" href="${input.action}/fail">Decline</a></p>`,
  );

export function outboxPage(
  rows: {
    channel: string;
    recipient: string;
    subject: string | null;
    body: string;
    created_at: Date;
  }[],
) {
  const lines = rows
    .map(
      (
        r,
      ) => `<tr><td>${r.created_at.toISOString().slice(0, 19).replace('T', ' ')}</td><td>${r.channel}</td>
        <td>${escape(r.recipient)}</td><td><strong>${escape(r.subject ?? '')}</strong><pre>${escape(r.body)}</pre></td></tr>`,
    )
    .join('');
  return layout(
    'Outbox',
    `<h1>Outbox</h1><p>Messages that would have been sent.</p>
     <table><tr><th>When (UTC)</th><th>Channel</th><th>To</th><th>Message</th></tr>${lines}</table>`,
  );
}

export const homePage = () =>
  layout(
    'Haulway API',
    `<h1>Haulway API</h1><p>The API is running. The web app is on port 5128.</p>
     <p><a class="button" href="/healthz">Health</a><a class="button quiet" href="/_dev/outbox">Outbox</a></p>`,
  );
