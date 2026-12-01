/**
 * Test-only driver for the headless E2E. Headless answers one task, so the
 * driver chains the follow-up owner turns a scenario needs (synchronously at
 * `turn/end`, so the run never goes idle in between) and runs slash commands
 * named in an owner message as `E2E_COMMAND[/line]`, logging their results.
 * Headless exports no plugin logs, so it also records warnings to a file.
 *
 *   ABMIND_E2E_FOLLOWUPS  JSON array of follow-up messages: a string is owner
 *                         text; {text, kind} stands in for another producer
 *                         (kind "schedule" is what dsh-schedule delivers)
 *   ABMIND_E2E_DRIVER_LOG JSON-lines log of command results
 *   ABMIND_E2E_WARN_LOG   plain-text log of warning and error messages
 */

import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { format } from "node:util";
import { createUserMessage } from "@deepseek-ai/dsh-llm";

export const name = "e2e-driver";
export const inject = ["agents", "commands"];

const WARN_LEVEL = 1;

function textOf(message) {
  return message.content.filter(block => block.type === "text").map(block => block.text).join("");
}

export function apply(ctx) {
  const followups = JSON.parse(process.env.ABMIND_E2E_FOLLOWUPS ?? "[]");
  let main = null;

  ctx.logger.exporter({
    levels: { default: WARN_LEVEL },
    export: message => {
      if (message.level > WARN_LEVEL) return;
      appendFileSync(process.env.ABMIND_E2E_WARN_LOG, `${message.type.toUpperCase()} [${message.name}] ${format(...message.args)}\n`);
    },
  });

  ctx.on("agent/created", ({ agent }) => {
    const origin = agent.session.header.origin;
    if (main === null && origin !== "subagent" && origin !== "side") main = agent.session.id;
    return undefined;
  });

  // Signal each placed sleep report, so the test proceeds once it is queued.
  ctx.on("agent/inbox/inserted", ({ message }) => {
    if (textOf(message).startsWith("[ABMIND SLEEP REPORT]")) writeFileSync(join(process.env.ABMIND_E2E_SYNC, "report.called"), "1");
  });

  ctx.on("agent/pre-step", async ({ agent, messages, step, signal }, next) => {
    // Queue the next owner turn while this one runs: the loop then opens it
    // as soon as this turn ends, so headless never sees an idle gap.
    if (agent.session.id === main && step === 1 && followups.length > 0) {
      const next = followups.shift();
      const { text, kind } = typeof next === "string" ? { text: next, kind: "user" } : next;
      agent.followup(createUserMessage({ content: [{ type: "text", text }], source: { kind } }));
    }
    for (const message of messages) {
      const line = textOf(message).match(/E2E_COMMAND\[(\/[^\]]+)\]/u)?.[1];
      if (line === undefined) continue;
      const execution = await ctx.commands.execute(agent, line, [], signal);
      appendFileSync(process.env.ABMIND_E2E_DRIVER_LOG, `${JSON.stringify({ line, result: execution?.result ?? null })}\n`);
    }
    return next();
  });
}
