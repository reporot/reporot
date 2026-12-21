export interface Pool {
  url: string;
  timeoutMs: number;
}

export function connectPool(url: string): Pool;
export function connectPool(url: string, timeoutMs: number): Pool;
export function connectPool(url: string, timeoutMs = 5000, tls?: boolean): Pool {
  const normalized = tls ? `${url}?ssl=true` : url;
  return { url: normalized, timeoutMs };
}
