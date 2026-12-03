/**
 * #1952: `abmind install-host dsh` delegates to `dsh plugin` and states the
 * daemon requirement. A recording stand-in for the dsh CLI proves the exact
 * command it runs.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { isolatedChildEnv } from "./test-support/runtime-isolation.js";

const INSTALL_HOST = join(__dirname, "../dist/cli/abmind-install-host.js");

describe("abmind install-host dsh", () => {
  let dir: string;
  let fakeDsh: string;
  let recorded: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "install-host-dsh-"));
    recorded = join(dir, "args.txt");
    fakeDsh = join(dir, "dsh");
    writeFileSync(fakeDsh, `#!/bin/sh\nprintf '%s\\n' "$@" > "${recorded}"\nexit "\${FAKE_DSH_EXIT:-0}"\n`);
    chmodSync(fakeDsh, 0o755);
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function run(args: string[], env: Record<string, string> = {}): { status: number; stdout: string; stderr: string } {
    const result = spawnSync("node", [INSTALL_HOST, "dsh", ...args], {
      encoding: "utf8",
      timeout: 10_000,
      env: isolatedChildEnv({ DSH_BIN: fakeDsh, ABMIND_HOME: dir, ABMIND_USER_ID: "owner-1", ...env }),
    });
    return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  }

  it("adds the bundle to the named profile and prints the lifecycle write-owner requirement", () => {
    const result = run(["--profile", "web"]);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(recorded, "utf8").trim().split("\n")).toEqual(["plugin", "--profile", "web", "add", "abmind-dsh"]);
    expect(result.stdout).toContain("ABMIND_LIFECYCLE_WRITE_OWNERS=owner-1");
    expect(result.stdout).toContain(".env.memory");
    expect(result.stdout).toContain("abmind restart");
    expect(result.stdout).toContain("ABMIND_USER_ID=owner-1");
  });

  it("removes a given bundle spec, and propagates a dsh failure", () => {
    expect(run(["--profile", "tui", "--bundle", "/opt/bundle", "--uninstall"]).status).toBe(0);
    expect(readFileSync(recorded, "utf8").trim().split("\n")).toEqual(["plugin", "--profile", "tui", "remove", "/opt/bundle"]);
    expect(run(["--profile", "tui"], { FAKE_DSH_EXIT: "3" }).status).toBe(3);
  });

  it("refuses to guess a profile", () => {
    const result = run([]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--profile <name> is required");
  });
});
