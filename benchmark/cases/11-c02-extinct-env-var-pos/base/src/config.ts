export function getCacheEndpoint(): string {
  return process.env.LEGACY_REDIS_SENTINEL_URL ?? 'redis://localhost:6379';
}
