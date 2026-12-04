import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { reconcile } from "./reconcile.js";

function seedTemplates(templates: string): void {
  mkdirSync(join(templates, "memory", "core"), { recursive: true });
  writeFileSync(join(templates, "memory", "core", "SOUL.md"), "I am <agentName>, autonomous.\n");
  writeFileSync(join(templates, "memory", "core", "memory-tools.md"), "# memory-tools\n");
  writeFileSync(join(templates, "memory", "core", "agent_notes.md"), "# agent_notes\n");

  mkdirSync(join(templates, "config"), { recursive: true });
  writeFileSync(join(templates, "config", ".env.memory"), "EMBEDDING_ENABLED=true\n");
  writeFileSync(join(templates, "config", "sleep.json"), JSON.stringify({ version: 1, defaults: { timeoutSec: 300 }, steps: [] }));

  mkdirSync(join(templates, "prompts", "sleep"), { recursive: true });
  writeFileSync(join(templates, "prompts", "sleep", "01-gc-noise.md"), "# gc\n");
}

describe("reconcile", () => {
  let templates: string;
  let home: string;

  beforeEach(() => {
    templates = mkdtempSync(join(tmpdir(), "abmind-recon-tpl-"));
    home = mkdtempSync(join(tmpdir(), "abmind-recon-home-"));
    seedTemplates(templates);
  });

  afterEach(() => {
    rmSync(templates, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  describe("SEED (memory/core, config)", () => {
    it("copies non-exception files on first run", () => {
      reconcile(templates, home);
      expect(existsSync(join(home, "memory", "core", "memory-tools.md"))).toBe(true);
      expect(existsSync(join(home, "memory", "core", "agent_notes.md"))).toBe(true);
      expect(existsSync(join(home, "config", ".env.memory"))).toBe(true);
    });

    it("does NOT copy SOUL.md (#1323, #1324 — personalized by soul-seeder)", () => {
      reconcile(templates, home);
      expect(existsSync(join(home, "memory", "core", "SOUL.md"))).toBe(false);
    });

    it("does not overwrite existing user-owned files", () => {
      mkdirSync(join(home, "memory", "core"), { recursive: true });
      const userFile = "# User's own notes\n";
      writeFileSync(join(home, "memory", "core", "agent_notes.md"), userFile);

      reconcile(templates, home);

      const content = readFileSync(join(home, "memory", "core", "agent_notes.md"), "utf-8");
      expect(content).toBe(userFile);
    });

    it("refreshes managed memory-tools.md on update while preserving other core files (#1977)", () => {
      reconcile(templates, home);
      const tools = join(home, "memory", "core", "memory-tools.md");
      expect(readFileSync(tools, "utf-8")).toBe("# memory-tools\n");

      // An existing home keeps a stale copy; the next update must heal it.
      writeFileSync(tools, "# stale store flags\n");
      const notes = join(home, "memory", "core", "agent_notes.md");
      const userNotes = "# user's own notes\n";
      writeFileSync(notes, userNotes);
      writeFileSync(join(templates, "memory", "core", "memory-tools.md"), "# current memory-tools\n");

      reconcile(templates, home);

      expect(readFileSync(tools, "utf-8")).toBe("# current memory-tools\n");
      expect(readFileSync(notes, "utf-8")).toBe(userNotes);
    });

    it("seeds sleep.json on first run and refreshes it on later runs (managed, #1912)", () => {
      // First run — absent → seeded from template.
      reconcile(templates, home);
      const seeded = join(home, "config", "sleep.json");
      expect(existsSync(seeded)).toBe(true);
      expect(readFileSync(seeded, "utf-8")).toContain('"steps":[]');

      // A stale pre-#1912 manifest gains the shipped steps on update.
      const stale = JSON.stringify({ version: 1, defaults: { timeoutSec: 300 }, steps: [] });
      writeFileSync(seeded, stale);
      writeFileSync(join(templates, "config", "sleep.json"), JSON.stringify({ version: 1, defaults: { timeoutSec: 300 }, steps: [{ name: "review-and-repair" }] }));

      // Second run — MANAGED must refresh the repo-owned file.
      reconcile(templates, home);
      expect(readFileSync(seeded, "utf-8")).toContain("review-and-repair");
    });

    it("delivers the open-loops step and prompt to a home with the previous manifest", () => {
      // Existing install: the previous shipped manifest and prompt set.
      mkdirSync(join(home, "config"), { recursive: true });
      mkdirSync(join(home, "prompts", "sleep"), { recursive: true });
      writeFileSync(join(home, "config", "sleep.json"), JSON.stringify({
        version: 1,
        defaults: { timeoutSec: 300 },
        steps: [{ name: "gc-noise", prompt: "01-gc-noise.md", runOn: ["normal"] }],
      }));
      writeFileSync(join(home, "prompts", "sleep", "01-gc-noise.md"), "# gc\n");

      // Updated package ships the new step and prompt.
      writeFileSync(join(templates, "config", "sleep.json"), JSON.stringify({
        version: 1,
        defaults: { timeoutSec: 300 },
        steps: [
          { name: "gc-noise", prompt: "01-gc-noise.md", runOn: ["normal"] },
          { name: "open-loops", prompt: "07-open-loops.md", runOn: ["normal", "ultimate"] },
        ],
      }));
      writeFileSync(join(templates, "prompts", "sleep", "07-open-loops.md"), "# Open Loops\n");

      reconcile(templates, home);
      expect(readFileSync(join(home, "config", "sleep.json"), "utf-8")).toContain("open-loops");
      expect(readFileSync(join(home, "prompts", "sleep", "07-open-loops.md"), "utf-8")).toBe("# Open Loops\n");
    });

    it("preserves operator edits to other user-owned config files", () => {
      reconcile(templates, home);
      const envFile = join(home, "config", ".env.memory");
      const operator = "EMBEDDING_ENABLED=false\n";
      writeFileSync(envFile, operator);

      reconcile(templates, home);
      expect(readFileSync(envFile, "utf-8")).toBe(operator);
    });
  });

  describe("OVERWRITE (prompts/sleep)", () => {
    it("overwrites prompts/sleep on every run", () => {
      reconcile(templates, home);
      // First run seeds the dir
      expect(existsSync(join(home, "prompts", "sleep", "01-gc-noise.md"))).toBe(true);

      // Modify the deployed file
      writeFileSync(join(home, "prompts", "sleep", "01-gc-noise.md"), "USER EDIT\n");

      // Second run should restore from template
      reconcile(templates, home);
      const content = readFileSync(join(home, "prompts", "sleep", "01-gc-noise.md"), "utf-8");
      expect(content).toBe("# gc\n");
    });

    it("removes stale files in OVERWRITE dirs", () => {
      // First run
      reconcile(templates, home);
      // Add a stale file the template doesn't have
      writeFileSync(join(home, "prompts", "sleep", "stale.md"), "stale");

      reconcile(templates, home);
      expect(existsSync(join(home, "prompts", "sleep", "stale.md"))).toBe(false);
    });
  });

  describe("missing template dirs", () => {
    it("is a no-op when template dir does not exist", () => {
      rmSync(templates, { recursive: true, force: true });
      expect(() => reconcile(templates, home)).not.toThrow();
      expect(existsSync(join(home, "memory", "core"))).toBe(false);
    });
  });
});
