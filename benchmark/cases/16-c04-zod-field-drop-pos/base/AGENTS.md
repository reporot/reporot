# Webhook Configuration Agents Guide

## WebhookConfigSchema

Settings validated by `WebhookConfigSchema` in `src/schemas.ts`:

| Field | Type | Description |
| :--- | :--- | :--- |
| `endpointUrl` | `string` | Target HTTPS callback URL |
| `retryBackoffMs` | `number` | Initial retry delay in milliseconds |
| `signingAlgorithm` | `string` | HMAC digest algorithm name |
