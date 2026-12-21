export function getApiDbUrl(): string {
  return process.env.PRIMARY_DATABASE_URL ?? 'postgres://localhost/app';
}
