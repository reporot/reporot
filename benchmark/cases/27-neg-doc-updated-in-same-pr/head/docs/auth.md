# Auth Middleware

## Token Verification

Call `verifyJwt` from `src/auth.ts` to validate inbound tokens:

```ts
const valid = verifyJwt(token, "api.example.com");
```
