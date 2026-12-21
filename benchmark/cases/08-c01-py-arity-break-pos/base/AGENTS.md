# Mailer Agent Notes

## Sending Digest Emails

Call `dispatch_digest_email` from `src/mailer.py` to queue a daily summary:

```python
dispatch_digest_email("a@b.com")
```
