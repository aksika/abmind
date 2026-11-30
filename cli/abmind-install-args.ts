/**
 * abmind install CLI argument parsing (#1308 pattern).
 *
 * Side-effect-free so tests can import it without running the installer.
 * `--no-service` is the hermetic-install gate: no host daemon, no login
 * autostart. E2E and scratch installs must pass it.
 */

export interface InstallFlags {
  upgrade: boolean;
  force: boolean;
  dryRun: boolean;
  nonInteractive: boolean;
  noService: boolean;
  passphrase?: string;
  username?: string;
  agentName?: string;
}

export function parseInstallFlags(argv: readonly string[]): InstallFlags {
  let passphrase: string | undefined;
  const ppIdx = argv.indexOf('--passphrase');
  if (ppIdx >= 0 && argv[ppIdx + 1]) passphrase = argv[ppIdx + 1];
  let username: string | undefined;
  const unIdx = argv.indexOf('--username');
  if (unIdx >= 0 && argv[unIdx + 1]) username = argv[unIdx + 1];
  let agentName: string | undefined;
  const anIdx = argv.indexOf('--agent-name');
  if (anIdx >= 0 && argv[anIdx + 1]) agentName = argv[anIdx + 1];
  return {
    upgrade: argv.includes('--upgrade'),
    force: argv.includes('--force'),
    dryRun: argv.includes('--dry-run'),
    nonInteractive: argv.includes('--non-interactive'),
    noService: argv.includes('--no-service'),
    passphrase,
    username,
    agentName,
  };
}
