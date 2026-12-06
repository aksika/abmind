/**
 * hook-output.ts — Format hook output for different host CLIs (#522).
 *
 * --format codex  → {"systemMessage": "..."}
 * --format gemini → {"hookSpecificOutput": {"additionalContext": "..."}}
 * (default)       → raw text (Claude Code)
 */

export type HookFormat = "raw" | "codex" | "gemini";

export function resolveHookFormat(): HookFormat {
  const idx = process.argv.indexOf("--format");
  if (idx === -1 || !process.argv[idx + 1]) return "raw";
  const val = process.argv[idx + 1]!.toLowerCase();
  if (val === "codex") return "codex";
  if (val === "gemini") return "gemini";
  return "raw";
}

function renderHookOutput(text: string, format: HookFormat): string | null {
  if (!text.trim()) return null;
  switch (format) {
    case "codex":
      return JSON.stringify({ systemMessage: text });
    case "gemini":
      return JSON.stringify({ hookSpecificOutput: { additionalContext: text } });
    default:
      return text;
  }
}

export function writeHookOutput(text: string, format: HookFormat): void {
  const payload = renderHookOutput(text, format);
  if (payload !== null) process.stdout.write(payload);
}

/**
 * #1981 — a hook that publishes context must let a piped stdout drain before
 * the process exits. The callback fires after the chunk is flushed (or reports
 * EPIPE), unlike the fire-and-forget write used by short exit paths.
 */
export async function writeHookOutputDrained(text: string, format: HookFormat): Promise<void> {
  const payload = renderHookOutput(text, format);
  if (payload === null) return;
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(payload, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}
