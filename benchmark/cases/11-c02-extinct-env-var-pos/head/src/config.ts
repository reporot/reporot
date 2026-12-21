export function getCacheEndpoint(): string {
  return process.env.VALKEY_CLUSTER_ENDPOINT ?? 'valkey://localhost:6379';
}
