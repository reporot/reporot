export function computeDeterministicDigest(input: string): string {
  return input.trim().toLowerCase();
}

export function normalizeHex(raw: string): string {
  return raw.toLowerCase();
}
