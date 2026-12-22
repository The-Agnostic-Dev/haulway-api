# Architecture

One Node process answers HTTP (`src/server.ts`), one or more run jobs (`src/worker/main.ts`). Both talk to one Postgres. There is no Redis and no message broker: the queue is the `jobs` table.

## A delivery from start to end

1. **Quote.** `quotes/service.ts` finds the zones, checks opening hours and capacity, and prices the trip with the rate card of that moment. A quote is good for 15 minutes.
2. **Booking.** `orders/create.ts` uses the quote, remembers the recipient in the address book, and holds the fee in the shop's wallet. For card payments the order waits in `pending_payment` until the provider's webhook arrives.
3. **Dispatch.** `dispatch/service.ts` works in rounds. Each round asks the best three riders (`scoring.ts`) and looks 40% further than the one before. The first who accepts gets the job. After six rounds the shop is told that nobody was found and the order goes back to `confirmed`.
4. **Trip.** `riders/trip.ts`: arrive, pick up (the fee is charged here, with waiting time after ten minutes), ride, arrive, hand over with proof. Three missed attempts send the parcel back.
5. **Money.** The rider is credited at the door. Cash the rider collects is a debt of the rider and is owed to the shop. When the rider hands it in, a settlement line for the shop is written.
6. **Payout.** `haulway-payouts` reads open settlement lines on every working day, claims them, pays, and reports each step to `/internal/payouts/events`.

## States

```
quoted -> pending_payment -> confirmed <-> searching -> assigned -> arrived_pickup -> picked_up
       -> in_transit -> arrived_dropoff -> delivered
                                        -> failed_attempt -> in_transit (again) or returning -> returned
```

An order can be cancelled until it is picked up. The table is `TRANSITIONS` in `orders/machine.ts`.

## Events

`publish` writes one job per subscriber in the same transaction as the change:

| Subscriber | Does |
| --- | --- |
| `notifications` | SMS to the recipient, email to the shop, push to the rider |
| `webhooks` | One delivery for each address of the shop that wants the event |
| `referrals` | Counts the first five deliveries of a shop that was referred |
| `legacy-wallet` | Copies the spendable balance to `merchant_wallets`, which v1 reads |

A handler can run twice. Each one has its own guard (a dedupe key, a unique index or a state check).

## Scheduled tasks

`worker/cron.ts`. Every worker looks once a minute, and a row in `cron_runs` decides who does the work.

| Task | When |
| --- | --- |
| Low balance warnings, closing shifts, clean-up | Every hour |
| Ledger check | 03:00 Lagos |
| Closing old support tickets | 06:00 Lagos |
| Invoices on the 1st, reminders for late ones | 07:00 in each city |
| Expiring rider documents | 09:00 in each city |
