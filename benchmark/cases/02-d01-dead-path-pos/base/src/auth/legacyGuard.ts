export function requireSession(headerValue: string | undefined): boolean {
  return typeof headerValue === 'string' && headerValue.startsWith('Bearer ');
}
