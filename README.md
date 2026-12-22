# Haulway API

> Haulway is a made-up company. This is a demo product: no real shops, riders or money.

Haulway moves parcels for shops in Lagos, Accra and Nairobi. Shops book deliveries on the web, with a CSV file or through this API. They pay from a prepaid wallet, by card or on a monthly invoice. Riders get offers on their phone, collect the parcel, hand it over against a code or a photo, and often collect cash for the shop. Haulway pays that cash out to the shop, and the riders their earnings.

Three repositories make up the product:

| Repository | What it does | Port |
| --- | --- | --- |
| `haulway-api` (this one) | Bookings, prices, dispatch, trips, wallets, refunds, support, webhooks | 5127 |
| `haulway-web` | Web app for shops, operations and support, and public tracking | 5128 |
| `haulway-payouts` | Sends money to banks and reconciles the statements | 5129 |

## Start it

With Docker:

```sh
docker compose up --build
```

Without, you need Node 22 and a Postgres 16:

```sh
cp .env.example .env
npm ci
npm run seed      # migrations and 40 days of demo data, about 40 seconds
npm run dev       # http://localhost:5127, with the job worker inside (INLINE_WORKER)
```

`npm run dev:worker` runs the worker as its own process, as in production. Set `INLINE_WORKER=false` then.

### Demo accounts

All of them use the password `haulway-demo`.

| Email | Who |
| --- | --- |
| `bukky@haulway.test` | Owner of Bukky's Fabrics, Lagos, two stores, much cash on delivery |
| `tunde@haulway.test`, `ngozi@haulway.test` | Manager and staff member of the same shop |
| `kola@haulway.test` | Kola Electronics, Lagos, pays by invoice |
| `greenbasket@haulway.test` | GreenBasket, Lagos, failed parcels wait at a hub |
| `akosua@haulway.test` | Akosua Beauty, Accra |
| `wanjiru@haulway.test` | Wanjiru Books, Nairobi |
| `newshop@haulway.test` | A shop that waits for approval |
| `ops@haulway.test`, `support@haulway.test`, `finance@haulway.test`, `admin@haulway.test` | Haulway staff |
| `musa@haulway.test`, `kofi@haulway.test`, `brian@haulway.test` | Riders, one per city |

### Things that only exist in development

- `/_dev/outbox` shows every email, SMS and push message (`?format=json` for scripts, `&to=` for one person).
- `/_dev/paylink` and `/_dev/mobicash` stand in for the payment providers. Their checkout pages have a pay and a decline button, and they call our webhooks like the real ones.
- `POST /_dev/jobs/run` runs all due jobs at once.
- `/_dev/webhook-receiver` is an address you can use as a merchant webhook.

## Code

- `src/modules/<name>`: one folder per subject with `routes.ts` (HTTP and input checks) and `service.ts` (rules and SQL). This is where new code goes.
- `src/v1`: the first API, frozen. The shop plugin uses it. Amounts are decimal strings in naira, cedi or shilling, states are the old six. `compat.ts` translates.
- `src/lib`: money, time, phone numbers, database helpers. No business rules.
- `src/providers`: payment providers behind one interface.
- `src/worker`: job handlers and scheduled tasks.
- `migrations`: plain SQL, applied in order. Never change one that has been released.

Read [docs/architecture.md](docs/architecture.md) before a first change, and [docs/money.md](docs/money.md) before touching anything with an amount in it. [docs/api.md](docs/api.md) lists the endpoints.

## Rules we keep

- Amounts are whole numbers of the smallest unit (kobo, pesewa, cent) and end in `_minor`. Only v1 and CSV files use decimals.
- Money moves through `postJournal`, never by updating a wallet.
- An order changes state through `transition`, which checks the step and writes the event.
- "Today" is the city's day: use `businessDate`.
- Everything that leaves the database (email, SMS, webhook, provider call) goes through a job, added in the same transaction as the change.

## Tests

```sh
npm run test:unit
npm run test:db     # needs Postgres. TEST_DATABASE_URL, default postgres://haulway:haulway@localhost:5432/haulway
```

The database tests create databases named `haulway_test_*`. `tests/seed.test.ts` builds the whole demo data and takes most of the time.
