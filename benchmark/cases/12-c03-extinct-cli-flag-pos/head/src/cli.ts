export function parseCliArgs(argv: string[]): { incrementalSync: boolean } {
  return {
    incrementalSync: argv.includes('--incremental-sync'),
  };
}
