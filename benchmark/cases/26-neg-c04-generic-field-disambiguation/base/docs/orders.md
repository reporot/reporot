# Orders Documentation

## Order Lifecycle

Every `Order` record defined in `prisma/schema.prisma` tracks fulfillment progress through `Order.status`:

| Field | Description |
| :--- | :--- |
| `status` | Current fulfillment state (`pending`, `paid`, `shipped`) |
| `totalCents` | Gross order total in cents |
