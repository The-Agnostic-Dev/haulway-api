# Runbook

**"ledger does not add up" in the logs.** Run `checkLedger` against a copy. `wallet_drift` means someone changed a wallet by hand, `unbalanced_journal` cannot happen through `postJournal`. Never fix a balance with an UPDATE. Post an adjustment.

**Jobs pile up.** `GET /v2/ops/queue` shows counts per kind. A dead job keeps its last error. Jobs of a crashed worker are released after two minutes.

**A provider is down.** Checkouts fail with 502 and the customer can try again. Payments that were started are looked up every few minutes for a day, so nothing is lost when the webhook does not arrive.

**A shop says webhooks stopped.** Look at the deliveries of the address. After 25 failures in a row it is switched off, and the shop can switch it on again.

**Changing prices.** Publish a new rate card with a start time. Never edit a card: old quotes and invoices point at it.
