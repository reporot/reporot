export function formatStatus(code: number): string {
  return code >= 200 && code < 300 ? 'ok' : 'error';
}
