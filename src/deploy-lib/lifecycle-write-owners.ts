/**
 * Lifecycle automatic-write owners for the abmind daemon.
 *
 * The daemon only accepts automatic lifecycle writes from an owner listed in
 * `lifecycleWriteOwners`. Fresh installs have no explicit value, so derive the
 * master user from the abtars user registry when both the daemon env file and
 * the process environment are silent. An existing value is never overwritten:
 * the operator's explicit allowlist wins.
 */

import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { abmindHome } from "../mem-paths.js";

const KEY = "ABMIND_LIFECYCLE_WRITE_OWNERS";

export interface LifecycleWriteOwnersOptions {
  /** Defaults to `<abmind home>/config/.env.memory`. */
  envPath?: string;
  /** Defaults to `~/.abtars/config/users.json`. */
  usersPath?: string;
  /** Process environment consulted before the user registry. */
  env?: NodeJS.ProcessEnv;
}

export interface LifecycleWriteOwnersResult {
  changed: boolean;
  owners: readonly string[];
  source: "explicit" | "environment" | "users" | "unresolved";
}

function parseOwners(value: string): string[] {
  return [...new Set(value.split(",").map(part => part.trim()).filter(part => part.length > 0))];
}

/** First non-empty value of the key in the env file; comments and empties are ignored. */
function readEnvValue(path: string): string | undefined {
  try {
    for (const line of readFileSync(path, "utf-8").split("\n")) {
      const trimmed = line.trim();
      if (trimmed === "" || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq < 0) continue;
      if (trimmed.slice(0, eq).trim() !== KEY) continue;
      const value = trimmed.slice(eq + 1).trim();
      if (value !== "") return value;
    }
  } catch {
    // Absent or unreadable config means "not configured".
  }
  return undefined;
}

/** Master user id from the abtars registry; guests and other roles are not owners. */
function readMasterUserId(path: string): string | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const users = (raw as { users?: unknown }).users;
    if (!Array.isArray(users)) return undefined;
    for (const entry of users) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const user = entry as { userId?: unknown; role?: unknown };
      if (user.role !== "master") continue;
      if (typeof user.userId !== "string") continue;
      const userId = user.userId.trim();
      if (userId !== "") return userId;
    }
  } catch {
    // No abtars registry (standalone abmind) leaves the owner unresolved.
  }
  return undefined;
}

function persistOwners(path: string, owners: readonly string[]): void {
  mkdirSync(dirname(path), { recursive: true });
  if (!existsSync(path)) writeFileSync(path, "", { encoding: "utf-8", mode: 0o600 });
  appendFileSync(
    path,
    `\n# Automatic lifecycle capture owner (master from abtars users.json when unset)\n${KEY}=${owners.join(",")}\n`,
    { encoding: "utf-8", mode: 0o600 },
  );
  chmodSync(path, 0o600);
}

/**
 * Ensure the daemon's lifecycle owner allowlist exists.
 *
 * Resolution order:
 * 1. A non-empty value already in `.env.memory` (explicit operator config).
 * 2. A non-empty `ABMIND_LIFECYCLE_WRITE_OWNERS` in the process environment.
 * 3. The `master` user from `~/.abtars/config/users.json`.
 *
 * An empty or absent registry leaves the config untouched. The caller decides
 * whether a changed value requires a daemon restart.
 */
export function ensureLifecycleWriteOwners(options: LifecycleWriteOwnersOptions = {}): LifecycleWriteOwnersResult {
  const envPath = options.envPath ?? join(abmindHome(), "config", ".env.memory");
  const usersPath = options.usersPath ?? join(homedir(), ".abtars", "config", "users.json");
  const env = options.env ?? process.env;

  const explicit = readEnvValue(envPath);
  if (explicit !== undefined) {
    return { changed: false, owners: parseOwners(explicit), source: "explicit" };
  }

  const fromEnvironment = env[KEY]?.trim();
  if (fromEnvironment) {
    const owners = parseOwners(fromEnvironment);
    if (owners.length > 0) {
      persistOwners(envPath, owners);
      return { changed: true, owners, source: "environment" };
    }
  }

  const master = readMasterUserId(usersPath);
  if (master === undefined) {
    return { changed: false, owners: [], source: "unresolved" };
  }
  persistOwners(envPath, [master]);
  return { changed: true, owners: [master], source: "users" };
}
