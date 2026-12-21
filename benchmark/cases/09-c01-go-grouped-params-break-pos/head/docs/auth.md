# Authentication Guide

## Verifying Access Tokens

Validate inbound tokens with `VerifyAccessSignature` from `pkg/token/verifier.go`:

```go
valid, err := VerifyAccessSignature(rawToken)
```
