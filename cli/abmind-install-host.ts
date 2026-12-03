#!/usr/bin/env node
/**
 * abmind install-host — atomic installer for host integrations (#368, #1952).
 * Usage: abmind install-host <claude|gemini|codex|dsh> [--uninstall] [--profile <name>] [--bundle <spec>]
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, symlinkSync, unlinkSync, lstatSync, readdirSync, copyFileSync, readlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { abmindHome } from "../src/mem-paths.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
// Resolve package root (works from dist/cli/ or cli/)
const pkgRoot = join(__dirname, "..", "..");

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h") || args.length === 0) {
  console.log(`abmind install-host — install abmind into a host AI tool

Usage: abmind install-host <claude|gemini|codex|dsh> [options]

Hosts:
  claude   — Claude Code (hooks + MCP + CLAUDE.md)
  gemini   — Gemini CLI (hooks + MCP + GEMINI.md)
  codex    — Codex CLI (hooks + CODEX.md)
  dsh      — DeepSeek Harness (abmind memory bundle)

Options:
  --uninstall         Remove abmind integration from the host
  --profile <name>    dsh: the profile to install into (required, e.g. web)
  --bundle <spec>     dsh: bundle package or path (default: abmind-dsh)`);
  process.exit(0);
}

function argValue(name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  return value !== undefined && !value.startsWith("-") ? value : undefined;
}

const uninstall = args.includes("--uninstall");
const optionValues = new Set([argValue("--profile"), argValue("--bundle")].filter((v): v is string => v !== undefined));
const host = args.find(a => !a.startsWith("-") && !optionValues.has(a));

if (!host || !["claude", "gemini", "codex", "dsh"].includes(host)) {
  console.error(`Error: unknown host "${host}". Use "claude", "gemini", "codex", or "dsh".`);
  process.exit(1);
}

if (host === "claude") {
  uninstall ? uninstallClaude() : installClaude();
} else if (host === "gemini") {
  uninstall ? uninstallGemini() : installGemini();
} else if (host === "codex") {
  uninstall ? uninstallCodex() : installCodex();
} else {
  installDsh(uninstall);
}

// ── DeepSeek Harness ───────────────────────────────────────────────────────

/** `dsh plugin --profile <p> add|remove <bundle>` installs into the profile's own package tree. */
function installDsh(remove: boolean): void {
  const profile = argValue("--profile");
  if (profile === undefined) {
    console.error(`Error: --profile <name> is required for dsh (the dsh profile to ${remove ? "remove from" : "install into"}, e.g. web).`);
    process.exit(1);
  }
  const bundle = argValue("--bundle") ?? "abmind-dsh";
  const dshBin = process.env.DSH_BIN ?? "dsh";
  const result = spawnSync(dshBin, ["plugin", "--profile", profile, remove ? "remove" : "add", bundle], {
    stdio: "inherit",
    // A package install, so generous; still bounded.
    timeout: 600_000,
  });
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code;
    console.error(code === "ENOENT"
      ? `Error: "${dshBin}" was not found. Install the DeepSeek Harness CLI or set DSH_BIN.`
      : `Error: dsh plugin failed: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);

  if (remove) {
    console.log(`\nRemoved ${bundle} from dsh profile "${profile}".`);
    return;
  }
  const principal = process.env.ABMIND_USER_ID ?? manifestPrincipal() ?? "<principal>";
  console.log(`\nInstalled ${bundle} into dsh profile "${profile}".`);
  console.log(`\nThe bundle acts for principal "${principal}": run dsh with ABMIND_USER_ID=${principal},`);
  console.log(`or set principalId in the profile's cordis.patch.yml.`);
  console.log(`The daemon must allow this principal's automatic lifecycle writes.`);
  console.log(`Add this line to ${join(abmindHome(), "config", ".env.memory")}:`);
  console.log(`  ABMIND_LIFECYCLE_WRITE_OWNERS=${principal}`);
  console.log(`then run: abmind restart`);
}

function manifestPrincipal(): string | undefined {
  try {
    const manifest = JSON.parse(readFileSync(join(abmindHome(), "manifest.json"), "utf-8")) as { encryptionUser?: unknown };
    return typeof manifest.encryptionUser === "string" ? manifest.encryptionUser : undefined;
  } catch {
    // No install yet: the operator supplies the principal.
    return undefined;
  }
}

// ── Claude Code ─────────────────────────────────────────────────────────────

function installClaude(): void {
  const claudeDir = join(homedir(), ".claude");
  const settingsPath = join(claudeDir, "settings.json");
  const backupPath = settingsPath + ".pre-abmind.bak";
  const claudeMdSource = join(pkgRoot, "claude-code-extension", "CLAUDE.md");
  const claudeMdTarget = join(claudeDir, "CLAUDE.md");
  const sourceSettings = JSON.parse(readFileSync(join(pkgRoot, "claude-code-extension", "settings.json"), "utf-8"));

  mkdirSync(claudeDir, { recursive: true });

  // Backup existing settings (once)
  if (existsSync(settingsPath) && !existsSync(backupPath)) {
    copyFileSync(settingsPath, backupPath);
    console.log(`✓ Backed up ${settingsPath} → ${backupPath}`);
  }

  // Merge hooks into settings.json
  let existing: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    try { existing = JSON.parse(readFileSync(settingsPath, "utf-8")); } catch { /* empty/corrupt — start fresh */ }
  }

  const merged = mergeHooks(existing, sourceSettings);
  writeFileSync(settingsPath, JSON.stringify(merged, null, 2) + "\n", "utf-8");
  console.log(`✓ Merged abmind hooks into ${settingsPath}`);

  // Symlink CLAUDE.md
  ensureSymlink(claudeMdSource, claudeMdTarget, "CLAUDE.md");

  console.log(`\n✅ abmind installed into Claude Code.`);
  console.log(`   MCP server: run "claude mcp add abmind abmind mcp" if not already registered.`);
}

function uninstallClaude(): void {
  const claudeDir = join(homedir(), ".claude");
  const settingsPath = join(claudeDir, "settings.json");
  const backupPath = settingsPath + ".pre-abmind.bak";
  const claudeMdTarget = join(claudeDir, "CLAUDE.md");

  // Remove symlink
  removeSymlink(claudeMdTarget, "CLAUDE.md");

  // Remove abmind hooks from settings
  if (existsSync(settingsPath)) {
    try {
      const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
      if (settings.hooks) {
        for (const event of Object.keys(settings.hooks)) {
          settings.hooks[event] = (settings.hooks[event] as unknown[]).filter(
            (group: any) => !JSON.stringify(group).includes("abmind")
          );
          if (settings.hooks[event].length === 0) delete settings.hooks[event];
        }
        if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
      }
      writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf-8");
      console.log(`✓ Removed abmind hooks from ${settingsPath}`);
    } catch { /* file corrupt or missing — nothing to do */ }
  }

  // Restore backup if settings is now empty
  if (existsSync(backupPath)) {
    console.log(`  Backup available at ${backupPath} (restore manually if needed)`);
  }

  console.log(`\n✅ abmind uninstalled from Claude Code.`);
  console.log(`   MCP: run "claude mcp remove abmind" to deregister the MCP server.`);
}

// ── Gemini CLI ──────────────────────────────────────────────────────────────

function installGemini(): void {
  const geminiDir = join(homedir(), ".gemini");
  const settingsPath = join(geminiDir, "settings.json");
  const backupPath = settingsPath + ".pre-abmind.bak";
  const hooksDir = join(geminiDir, "hooks");
  const geminiMdSource = join(pkgRoot, "gemini-extension", "GEMINI.md");
  const geminiMdTarget = join(geminiDir, "GEMINI.md");
  const sourceHooks = join(pkgRoot, "gemini-extension", "hooks", "hooks.json");

  mkdirSync(geminiDir, { recursive: true });
  mkdirSync(hooksDir, { recursive: true });

  // Backup existing settings (once)
  if (existsSync(settingsPath) && !existsSync(backupPath)) {
    copyFileSync(settingsPath, backupPath);
    console.log(`✓ Backed up ${settingsPath} → ${backupPath}`);
  }

  // Enable tools.enableHooks in settings.json
  let settings: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    try { settings = JSON.parse(readFileSync(settingsPath, "utf-8")); } catch { /* start fresh */ }
  }
  if (!(settings as any).tools) (settings as any).tools = {};
  (settings as any).tools.enableHooks = true;
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf-8");
  console.log(`✓ Enabled tools.enableHooks in ${settingsPath}`);

  // Copy hooks.json
  const targetHooksJson = join(hooksDir, "hooks.json");
  if (existsSync(targetHooksJson)) {
    // Merge — don't overwrite existing hooks
    try {
      const existing = JSON.parse(readFileSync(targetHooksJson, "utf-8"));
      const source = JSON.parse(readFileSync(sourceHooks, "utf-8"));
      const merged = mergeHooks(existing, source);
      writeFileSync(targetHooksJson, JSON.stringify(merged, null, 2) + "\n", "utf-8");
      console.log(`✓ Merged abmind hooks into ${targetHooksJson}`);
    } catch {
      copyFileSync(sourceHooks, targetHooksJson);
      console.log(`✓ Copied hooks.json to ${targetHooksJson}`);
    }
  } else {
    copyFileSync(sourceHooks, targetHooksJson);
    console.log(`✓ Copied hooks.json to ${targetHooksJson}`);
  }

  // Symlink GEMINI.md
  ensureSymlink(geminiMdSource, geminiMdTarget, "GEMINI.md");

  console.log(`\n✅ abmind installed into Gemini CLI.`);
}

function uninstallGemini(): void {
  const geminiDir = join(homedir(), ".gemini");
  const settingsPath = join(geminiDir, "settings.json");
  const backupPath = settingsPath + ".pre-abmind.bak";
  const hooksJson = join(geminiDir, "hooks", "hooks.json");
  const geminiMdTarget = join(geminiDir, "GEMINI.md");

  // Remove symlink
  removeSymlink(geminiMdTarget, "GEMINI.md");

  // Remove abmind hooks from hooks.json
  if (existsSync(hooksJson)) {
    try {
      const hooks = JSON.parse(readFileSync(hooksJson, "utf-8"));
      if (hooks.hooks) {
        for (const event of Object.keys(hooks.hooks)) {
          hooks.hooks[event] = (hooks.hooks[event] as unknown[]).filter(
            (group: any) => !JSON.stringify(group).includes("abmind")
          );
          if (hooks.hooks[event].length === 0) delete hooks.hooks[event];
        }
        if (Object.keys(hooks.hooks).length === 0) delete hooks.hooks;
      }
      writeFileSync(hooksJson, JSON.stringify(hooks, null, 2) + "\n", "utf-8");
      console.log(`✓ Removed abmind hooks from ${hooksJson}`);
    } catch { /* nothing to do */ }
  }

  // Remove tools.enableHooks if we set it
  if (existsSync(settingsPath)) {
    try {
      const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
      if (settings.tools?.enableHooks) {
        delete settings.tools.enableHooks;
        if (Object.keys(settings.tools).length === 0) delete settings.tools;
        writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf-8");
        console.log(`✓ Removed tools.enableHooks from ${settingsPath}`);
      }
    } catch { /* nothing to do */ }
  }

  if (existsSync(backupPath)) {
    console.log(`  Backup available at ${backupPath} (restore manually if needed)`);
  }

  console.log(`\n✅ abmind uninstalled from Gemini CLI.`);
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function mergeHooks(existing: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  const result = { ...existing };
  const sourceHooks = (source as any).hooks ?? {};
  if (!result.hooks) result.hooks = {};

  for (const [event, groups] of Object.entries(sourceHooks)) {
    const existingGroups = (result.hooks as any)[event] ?? [];
    // Skip if abmind hooks already present for this event
    const alreadyHas = existingGroups.some((g: any) => JSON.stringify(g).includes("abmind"));
    if (!alreadyHas) {
      (result.hooks as any)[event] = [...existingGroups, ...(groups as unknown[])];
    }
  }
  return result;
}

function ensureSymlink(source: string, target: string, label: string): void {
  try {
    const stat = lstatSync(target);
    if (stat.isSymbolicLink()) {
      if (readlinkSync(target) === source) {
        console.log(`✓ ${label} symlink already correct`);
        return;
      }
      unlinkSync(target);
    } else {
      console.log(`  ⚠ ${target} exists (not a symlink) — skipping`);
      return;
    }
  } catch { /* doesn't exist — proceed */ }
  symlinkSync(source, target);
  console.log(`✓ Symlinked ${label} → ${source}`);
}

function removeSymlink(target: string, label: string): void {
  if (!existsSync(target)) return;
  try {
    const stat = lstatSync(target);
    if (stat.isSymbolicLink()) {
      unlinkSync(target);
      console.log(`✓ Removed ${label} symlink`);
    } else {
      console.log(`  ⚠ ${target} is not a symlink — skipping removal`);
    }
  } catch { /* nothing to do */ }
}

// ── Codex CLI ───────────────────────────────────────────────────────────────

function installCodex(): void {
  const codexDir = join(homedir(), ".codex");
  const hooksTarget = join(codexDir, "hooks.json");
  const codexMdSource = join(pkgRoot, "codex-extension", "CODEX.md");
  const codexMdTarget = join(codexDir, "CODEX.md");
  const sourceHooks = join(pkgRoot, "codex-extension", "hooks.json");

  mkdirSync(codexDir, { recursive: true });

  // Merge hooks into existing hooks.json or create new
  if (existsSync(hooksTarget)) {
    const existing = JSON.parse(readFileSync(hooksTarget, "utf-8"));
    const source = JSON.parse(readFileSync(sourceHooks, "utf-8"));
    // Merge: add abmind hooks to each event
    for (const [event, groups] of Object.entries(source.hooks)) {
      if (!existing.hooks) existing.hooks = {};
      if (!existing.hooks[event]) existing.hooks[event] = [];
      // Remove old abmind entries
      existing.hooks[event] = (existing.hooks[event] as unknown[]).filter(
        (g: any) => !JSON.stringify(g).includes("abmind")
      );
      existing.hooks[event].push(...(groups as unknown[]));
    }
    writeFileSync(hooksTarget, JSON.stringify(existing, null, 2) + "\n", "utf-8");
    console.log(`✓ Merged abmind hooks into ${hooksTarget}`);
  } else {
    copyFileSync(sourceHooks, hooksTarget);
    console.log(`✓ Created ${hooksTarget}`);
  }

  ensureSymlink(codexMdSource, codexMdTarget, "CODEX.md");

  console.log(`\n✅ abmind installed for Codex CLI.`);
  console.log(`   Hooks: SessionStart (wakeup), UserPromptSubmit (recall), Stop (store)`);
}

function uninstallCodex(): void {
  const codexDir = join(homedir(), ".codex");
  const hooksTarget = join(codexDir, "hooks.json");
  const codexMdTarget = join(codexDir, "CODEX.md");

  removeSymlink(codexMdTarget, "CODEX.md");

  if (existsSync(hooksTarget)) {
    try {
      const existing = JSON.parse(readFileSync(hooksTarget, "utf-8"));
      if (existing.hooks) {
        for (const event of Object.keys(existing.hooks)) {
          existing.hooks[event] = (existing.hooks[event] as unknown[]).filter(
            (g: any) => !JSON.stringify(g).includes("abmind")
          );
          if (existing.hooks[event].length === 0) delete existing.hooks[event];
        }
        if (Object.keys(existing.hooks).length === 0) delete existing.hooks;
      }
      writeFileSync(hooksTarget, JSON.stringify(existing, null, 2) + "\n", "utf-8");
      console.log(`✓ Removed abmind hooks from ${hooksTarget}`);
    } catch { /* corrupt — skip */ }
  }

  console.log(`\n✅ abmind uninstalled from Codex CLI.`);
}
