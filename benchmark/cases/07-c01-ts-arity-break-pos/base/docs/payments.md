# Payments Guide

## Charging a Customer

Use `chargeCustomer` from `src/payments.ts` to capture a one-time payment:

```ts
const ok = await chargeCustomer(custId, 4900);
```
