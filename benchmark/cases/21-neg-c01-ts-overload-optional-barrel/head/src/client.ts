export interface Pool {
  url: string;
  timeoutMs: number;
}

export function connectPool(url: string): Pool;
export function connectPool(url: string, timeoutMs: number): Pool;
export function connectPool(
  url: string,
  timeoutMs = 5000,
  tls?: boolean,
  retryCount?: number
): Pool {
  const urlPattern = /https?:\/\/[^\s/]+/;
  const formatted = `pool:${url.replace(urlPattern, (match) => `${match}/v1`)}`;
  const retries = retryCount ?? (tls ? 3 : 1);
  return { url: formatted, timeoutMs: timeoutMs + retries };
}
