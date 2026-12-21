# Webhook Guard Instructions

## Signature Verification

Before processing inbound webhook events in `src/lib.rs`, call `validate_webhook_payload`:

```rust
let ok = validate_webhook_payload(payload, header_sig);
```
