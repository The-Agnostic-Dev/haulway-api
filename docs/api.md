# API

Base address: `http://localhost:5127`. Answers are `{ "data": ... }`, lists add `{ "page": { "next_cursor": ... } }`. Errors are `{ "error": { "code", "message", "details" } }`.

## Signing in

- People: `POST /v2/auth/sign-in` returns a token. Send it as `Authorization: Bearer <token>`. Someone who works for several shops picks one with `X-Merchant-Id`.
- Systems: `X-Api-Key: hw_test_...`, made under Settings, API keys. Scopes: `orders:read`, `orders:write`, `wallet:read`, `webhooks:write`, `reports:read`.

Creating an order or a top-up accepts an `Idempotency-Key` header (8 to 120 characters). Keys are kept for 24 hours.

## Orders

| | |
| --- | --- |
| `POST /v2/quotes` | Price for a drop-off point. Good for 15 minutes |
| `POST /v2/orders` | Book. With `quote_id` the price is the quoted one |
| `GET /v2/orders` | `status` (comma separated), `q`, `store_id`, `from`, `to`, `late`, `cursor`, `limit` |
| `GET /v2/orders/:id` | By id or tracking code |
| `PATCH /v2/orders/:id` | Contact details, until pickup |
| `POST /v2/orders/:id/reschedule` | Move a scheduled pickup to another free slot; answers with the pickup time and unchanged price |
| `POST /v2/orders/:id/cancel` | Free for 5 minutes after a rider was found, then half the fee |
| `POST /v2/orders/:id/request-rider` | Look for a rider again |
| `GET /v2/track/:code` | Public |

```json
{
  "recipient": { "name": "Bola Adeyemi", "phone": "08031234567" },
  "dropoff": { "address": "12 Herbert Macaulay Way, Yaba", "lat": 6.5095, "lng": 3.3711 },
  "package_size": "small",
  "service": "same_day",
  "cod_minor": 1500000,
  "merchant_reference": "SO-1001"
}
```

`service` is `standard`, `same_day` or `scheduled` (with `scheduled_for`).

## Money

| | |
| --- | --- |
| `GET /v2/wallet` | Balance, what is held, what is owed to you |
| `GET /v2/wallet/statement` | Newest first |
| `POST /v2/payments/top-up` | Returns a `checkout_url` |
| `GET /v2/payouts` | Cash on delivery paid to your bank |

## Webhooks

`POST /v2/webhooks` with a `url` and `events` (or `["*"]`). Each call carries `X-Haulway-Timestamp` and `X-Haulway-Signature`: the hex HMAC-SHA256 of `<timestamp>.<body>` with the secret of that address. Answer with a 2xx status within 6 seconds. We try again after 1 minute, 5 minutes, 25 minutes, 2 hours and 10 hours, then every 12 hours, 8 times in all. An address that fails 25 times in a row is switched off.

Events: `order.confirmed`, `order.assigned`, `order.picked_up`, `order.in_transit`, `order.delivered`, `order.failed_attempt`, `order.returned`, `order.cancelled`, `refund.completed`, `payout.paid`, `payout.failed`.

## v1

Frozen. See `src/v1/routes.ts`.
