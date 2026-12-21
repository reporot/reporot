def dispatch_digest_email(recipient: str, *, template_id: str = "default") -> bool:
    return bool(recipient) and bool(template_id)
