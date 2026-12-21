# Billing Data Model

## Subscription Model

Fields stored on `Subscription` in `prisma/schema.prisma`:

| Field | Column | Description |
| :--- | :--- | :--- |
| `id` | `id` | Primary key |
| `accountId` | `account_id` | Owning customer account |
| `legacyPlanCode` | `legacy_plan_code` | Historical billing tier code |
| `active` | `active` | Whether renewal is enabled |
