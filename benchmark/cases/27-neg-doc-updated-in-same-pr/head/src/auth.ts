export function verifyJwt(token: string, audience: string): boolean {
  return token.split('.').length === 3 && audience.length > 0;
}
