import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureLifecycleWriteOwners } from "./lifecycle-write-owners.js";

const KEY = "ABMIND_LIFECYCLE_WRITE_OWNERS";

let dir: string;
let envPath: string;
let usersPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "abmind-lifecycle-owners-"));
  envPath = join(dir, ".env.memory");
  usersPath = join(dir, "users.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeUsers(users: unknown): void {
  writeFileSync(usersPath, JSON.stringify({ users }), "utf-8");
}

function envFile(): string {
  return readFileSync(envPath, "utf-8");
}

describe("ensureLifecycleWriteOwners", () => {
  it("preserves an explicit operator value and does not consult the registry", () => {
    writeFileSync(envPath, `${KEY}=custom-owner\n`, { encoding: "utf-8", mode: 0o600 });
    writeUsers([{ userId: "master-user", role: "master" }]);

    const result = ensureLifecycleWriteOwners({ envPath, usersPath, env: {} });

    expect(result).toEqual({ changed: false, owners: ["custom-owner"], source: "explicit" });
    expect(envFile()).toBe(`${KEY}=custom-owner\n`);
  });

  it("writes the master from the abtars registry when no value is configured", () => {
    writeFileSync(envPath, "MEMORY_ENABLED=true\n", { encoding: "utf-8", mode: 0o600 });
    writeUsers([
      { userId: "master-user", role: "master" },
      { userId: "member", role: "user" },
      { userId: "stranger", role: "guest" },
    ]);

    const result = ensureLifecycleWriteOwners({ envPath, usersPath, env: {} });

    expect(result).toEqual({ changed: true, owners: ["master-user"], source: "users" });
    expect(envFile()).toContain(`${KEY}=master-user`);
    expect(envFile()).not.toContain("member");
    expect(envFile()).not.toContain("stranger");
  });

  it("prefers an explicit process environment value over the registry", () => {
    writeUsers([{ userId: "master-user", role: "master" }]);

    const result = ensureLifecycleWriteOwners({
      envPath,
      usersPath,
      env: { [KEY]: "env-owner, env-owner-2,env-owner" },
    });

    expect(result).toEqual({ changed: true, owners: ["env-owner", "env-owner-2"], source: "environment" });
    expect(envFile()).toContain(`${KEY}=env-owner,env-owner-2`);
  });

  it("replaces an empty value with the master rather than treating it as explicit", () => {
    writeFileSync(envPath, `${KEY}=\n`, { encoding: "utf-8", mode: 0o600 });
    writeUsers([{ userId: "master-user", role: "master" }]);

    const result = ensureLifecycleWriteOwners({ envPath, usersPath, env: {} });

    expect(result).toEqual({ changed: true, owners: ["master-user"], source: "users" });
    expect(envFile()).toContain(`${KEY}=master-user`);
  });

  it("leaves the config untouched when the registry has no master", () => {
    writeFileSync(envPath, "MEMORY_ENABLED=true\n", { encoding: "utf-8", mode: 0o600 });
    writeUsers([{ userId: "member", role: "user" }, { userId: "stranger", role: "guest" }]);

    const result = ensureLifecycleWriteOwners({ envPath, usersPath, env: {} });

    expect(result).toEqual({ changed: false, owners: [], source: "unresolved" });
    expect(envFile()).toBe("MEMORY_ENABLED=true\n");
  });

  it("leaves the config untouched when no registry exists", () => {
    writeFileSync(envPath, "MEMORY_ENABLED=true\n", { encoding: "utf-8", mode: 0o600 });

    const result = ensureLifecycleWriteOwners({ envPath, usersPath, env: {} });

    expect(result).toEqual({ changed: false, owners: [], source: "unresolved" });
    expect(envFile()).toBe("MEMORY_ENABLED=true\n");
  });
});
