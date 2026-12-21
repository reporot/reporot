export function parseCliArgs(argv: string[]): { legacySync: boolean } {
  return {
    legacySync: argv.includes('--legacy-sync-mode'),
  };
}
