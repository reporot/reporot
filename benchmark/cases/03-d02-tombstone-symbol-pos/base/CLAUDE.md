# Billing Operations Guide

## Nightly Reconciliation

When replaying failed settlement batches from `src/billing.ts`, invoke `reconcileLegacyInvoiceBatch` with the target batch identifier.
