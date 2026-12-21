export function verifyJwt(token: string): boolean {
  return token.split('.').length === 3;
}
