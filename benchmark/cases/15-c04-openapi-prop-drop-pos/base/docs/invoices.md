# Invoice Reference

### Invoice Schema

`Invoice` objects defined in `openapi.yaml` expose the following properties:

| Property | Type | Notes |
| :--- | :--- | :--- |
| `invoice_id` | `string` | Unique invoice identifier |
| `tax_exemption_cert` | `string` | Optional tax exemption certificate code |
| `total_cents` | `integer` | Total billed amount in cents |

```json
{
  "invoice_id": "inv_001",
  "tax_exemption_cert": "EXEMPT-42",
  "total_cents": 19900
}
```
