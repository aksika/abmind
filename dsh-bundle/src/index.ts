/**
 * abmind memory for the DeepSeek Harness. A thin in-process bundle: dsh seams
 * map to the abmind universal host entry points and shared tools.
 */

import type { Context } from "@deepseek-ai/cordis";
import { SecretHandleStore } from "abmind";
import { Config, resolveConfig } from "./config.js";
import { AbmindConnection } from "./connection.js";
import { BundleRuntime } from "./runtime.js";
import type { ImLookupLike } from "./session-policy.js";
import { createMemoryTools, scrubListener, SecretScrubber } from "./tools.js";
import { SleepProvider } from "./sleep.js";
import { registerCommands } from "./commands.js";

export const name = "abmind-memory";
export const inject = [
  "agents",
  "sessionProjections",
  "tools",
  "systemPrompt",
  "shell",
  "sandboxPolicy",
  "workingDirectory",
  "commands",
  "skills",
];

export { Config };

export async function apply(ctx: Context, rawConfig: Config): Promise<void> {
  const config = resolveConfig(rawConfig);
  const logger = {
    warn(message: string): void {
      ctx.logger.warn("abmind-memory: %s", message);
    },
  };
  const connection = new AbmindConnection(config);
  const runtime = new BundleRuntime({ ctx, config, connection, logger, im: () => lookupIm(ctx) });
  await runtime.install();

  const scrubber = new SecretScrubber();
  const secretStore = new SecretHandleStore();
  for (const tool of createMemoryTools({ ctx, connection, logger, runtime, secretStore, scrubber })) {
    ctx.tools.register(tool);
  }
  ctx.on("tools/post-execute", scrubListener(scrubber), { prepend: true });

  const sleep = new SleepProvider({ ctx, config, connection, logger, runtime });
  registerCommands(ctx, { config, connection, logger, runtime, sleep });

  // A daemon that was down when dsh started, or restarted since, is served
  // again as soon as any call reconnects, without restarting dsh.
  connection.onConnect(() => {
    void sleep.ensureServing().catch((error: unknown) => {
      logger.warn(`sleep provider start failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  });
  ctx.effect(() => {
    // Serving sleep keeps reconnecting while the daemon is down; otherwise
    // the first hook call connects.
    sleep.ensureServing().catch((error: unknown) => {
      logger.warn(`sleep provider start failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    return async () => {
      await sleep.stop();
      await runtime.drain();
      await connection.close();
      await sleep.settled();
    };
  }, "abmind-memory lifecycle");
}

/** The IM service when its plugin is active; it may load after this bundle. */
function lookupIm(ctx: Context): ImLookupLike | undefined {
  const im: unknown = ctx.get("im");
  if (typeof im !== "object" || im === null || !("sessions" in im) || !("chat" in im)) return undefined;
  const { sessions, chat } = im;
  if (typeof chat !== "function" || typeof sessions !== "object" || sessions === null || !("get" in sessions)
    || typeof sessions.get !== "function") {
    return undefined;
  }
  // Shape checked above; the IM plugin is an optional, untyped dependency.
  return im as ImLookupLike;
}
