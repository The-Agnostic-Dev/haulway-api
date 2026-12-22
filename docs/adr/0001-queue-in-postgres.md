# 1. The job queue lives in Postgres

Accepted, March 2025.

We need background jobs for SMS, webhooks and dispatch rounds. Redis with a queue library was the obvious choice. We chose a `jobs` table with `FOR UPDATE SKIP LOCKED` because:

- a job can be added in the same transaction as the change it belongs to, so there is no "order saved, SMS lost";
- there is one thing less to run in three cities;
- we have about 40 jobs a second at peak, far below what Postgres can do.

The price: workers poll twice a second, and the table has to be cleaned. If we ever need more than a few hundred jobs a second we will look again.
