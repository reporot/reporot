pub fn validate_webhook_payload(body: &[u8], sig: &str) -> bool {
    !body.is_empty() && !sig.is_empty()
}
