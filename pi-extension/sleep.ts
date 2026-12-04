/**
 * Sleep service for the Pi extension. abmind decides when a run happens; this
 * module holds the standing lease and calls the host's model runner for each
 * completion. Only a local connection can serve, because sleep steps write on
 * the daemon host.
 */

import { serveSleep } from "../src/sleep-service/serve-sleep.js";
import type { AbmindClient } from "../src/abmind-client.js";
import type { ServeSleepHandle } from "../src/sleep-service/serve-sleep.js";
import type { PiSleepEvent, PiSleepRunner } from "./types.js";

export class PiSleepProvider {
  private readonly runner: PiSleepRunner | undefined;
  private readonly onEvent: ((event: PiSleepEvent) => void) | undefined;
  private readonly warn: (message: string) => void;
  private handle: ServeSleepHandle | null = null;
  private starting: Promise<void> | null = null;
  private stopped = false;

  constructor(runner: PiSleepRunner | undefined, warn: (message: string) => void, onEvent?: (event: PiSleepEvent) => void) {
    this.runner = runner;
    this.warn = warn;
    this.onEvent = onEvent;
  }

  get serving(): boolean {
    return this.handle !== null;
  }

  async ensureServing(client: AbmindClient, localTrust: boolean): Promise<void> {
    if (this.handle !== null || this.runner === undefined) return;
    if (!localTrust) return;
    // session_shutdown stops the old pump; a following session_start in the
    // same Pi process (plain Pi /new, reload, switch) re-enables serving.
    this.stopped = false;
    this.starting ??= this.start(client).finally(() => { this.starting = null; });
    await this.starting;
  }

  private async start(client: AbmindClient): Promise<void> {
    const runner = this.runner;
    if (runner === undefined) return;
    try {
      this.handle = serveSleep(client, request => runner(request), {
        proposalOnly: true,
        onProgress: event => {
          // A stopped pump must be startable again on the next hook: forget the
          // handle before forwarding the event to the host.
          if (event.type === "stopped") this.handle = null;
          if (event.type === "lease_lost") this.warn(`sleep lease lost: ${event.reason}`);
          if (event.type === "failed") this.warn(`sleep step failed: ${event.reason}`);
          this.onEvent?.({
            type: event.type,
            ...("runId" in event ? { runId: event.runId } : {}),
            ...("stepId" in event ? { stepId: event.stepId } : {}),
            ...("reason" in event ? { reason: event.reason } : {}),
          });
        },
      });
    } catch (error: unknown) {
      this.warn(`sleep provider start failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const handle = this.handle;
    this.handle = null;
    if (handle !== null) await handle.stop();
  }
}
