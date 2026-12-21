# Accounts Schema

## accounts

Columns for `accounts` in `db/schema.sql`:

| Column | Type | Notes |
| :--- | :--- | :--- |
| `id` | `TEXT` | Primary key |
| `legacy_oauth_refresh` | `TEXT` | Legacy OAuth refresh token column |
| `email` | `TEXT` | Verified email address |
