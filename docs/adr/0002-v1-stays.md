# 2. The first API stays

Accepted, September 2025.

About 300 shops use the WooCommerce plugin, and most never update it. The plugin talks to `/v1`. We keep `/v1` working on top of the new tables and translate in one place, `src/v1/compat.ts`: states, the name of the same-day service, and amounts.

We do not add anything to v1. `merchant_wallets` and `orders.delivery_fee` exist only for it.
