// #1925 — abmind install argument parsing.
// `--no-service` is the hermetic-install gate: tests and scratch installs
// must never register a host daemon or login autostart.
import { describe, it, expect } from "vitest";
import { parseInstallFlags } from "../cli/abmind-install-args.js";

describe("abmind install parseInstallFlags", () => {
  it("defaults --no-service to false", () => {
    expect(parseInstallFlags([])).toEqual({
      upgrade: false,
      force: false,
      dryRun: false,
      nonInteractive: false,
      noService: false,
      passphrase: undefined,
      username: undefined,
      agentName: undefined,
    });
  });

  it("recognizes --no-service", () => {
    expect(parseInstallFlags(["--no-service"]).noService).toBe(true);
    expect(parseInstallFlags(["--no-service", "--non-interactive", "--username", "u"]))
      .toMatchObject({ noService: true, nonInteractive: true, username: "u" });
  });

  it("leaves existing install flags intact", () => {
    expect(parseInstallFlags(["--upgrade", "--force", "--dry-run"]))
      .toMatchObject({ upgrade: true, force: true, dryRun: true, noService: false });
  });
});
