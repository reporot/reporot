def dispatch_digest_email(
    recipient: str,
    tenant_id: str,
    region_code: str,
    *,
    template_id: str,
) -> bool:
    return bool(recipient and tenant_id and region_code and template_id)
