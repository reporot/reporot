pub fn validate_webhook_payload(
    body: &[u8],
    sig: &str,
    timestamp: i64,
    secret: &[u8],
) -> bool {
    !body.is_empty() && !sig.is_empty() && timestamp > 0 && !secret.is_empty()
}
