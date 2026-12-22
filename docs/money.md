# Money

Every movement is a journal with two or more entries that add up to zero. Wallet balances are the sum of their entries, and the nightly ledger check compares the two.

| Wallet | Owner | Positive means |
| --- | --- | --- |
| `main` | Shop | The shop can spend it |
| `payable` | Shop, rider | Haulway owes them |
| `cod_float` | Rider | (always zero or negative) cash the rider carries |
| `revenue`, `vat` | Haulway | Earned, and owed to the tax office |
| `provider`, `cash`, `claims` | Haulway | (usually negative) money that is with someone else |

## What is booked when

| Moment | From | To |
| --- | --- | --- |
| Top-up arrives | provider | shop main |
| Booking | nothing moves, the fee is held on shop main | |
| Pickup | shop main | revenue, vat |
| Late cancellation | shop main | rider payable (60%), revenue, vat |
| Delivery | revenue | rider payable |
| Cash collected | rider cod_float | shop payable |
| Cash handed in | cash | rider cod_float |
| Payout paid | shop or rider payable | cash |
| Refund to the wallet | revenue, vat | shop main |
| Claim approved | claims | shop main |

Prices include VAT. `splitVat` takes it out: 107.50 at 7.5% is 100.00 and 7.50.

Shops on invoice go below zero on `main`, down to their credit limit. A paid invoice brings them back up.

## Limits per currency

`src/lib/limits.ts` holds the amounts that are set by feel (waiting time, cash limits, the fee for handling cash). Do not convert them with an exchange rate.

## Rounding

Half away from zero (`roundHalfUp`), once per line and never on a total. `allocate` splits an amount so that the parts add up.
