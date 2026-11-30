/**
 * sleep-service/serve-sleep.ts — owner-side sleep runner for long-running
 * harnesses (#1968).
 *
 * `serveSleep` opens one standing runtime lease, pumps completion requests,
 * and calls the harness's `runPrompt` for each one. abmind decides when sleep
 * runs; the harness only supplies a model. The runner depends only on
 * AbmindClient but requires a local transport, because sleep steps write files
 * on the daemon's host.
 *
 * Extracted from the generic part of abtars' sleep capability. The sleep
 * card, status file, sandbox tool policy, quarantine and logging stay
 * host-side.
 */

import type { AbmindClient } from "../abmind-client.js";
import { SLEEP_PROVIDER_CLEANUP_HEADROOM_MS } from "../sleep/step-deadlines.js";
import { redactSecrets } from "../redact-secrets.js";

export interface ServeSleepRequest {
  readonly prompt: string;
  /** Absolute provider deadline: the harness must stop generation by then. */
  readonly deadline: number;
  readonly proposalOnly: boolean;
  readonly signal: AbortSignal;
}

export type ServeSleepPromptResult = string | { text: string; outcome?: string };

export type ServeSleepRunPrompt = (request: ServeSleepRequest) => Promise<ServeSleepPromptResult>;

export type ServeSleepProgress =
  | { type: "lease_opened"; leaseId: string }
  | { type: "waiting_for_lease" }
  | { type: "lease_lost"; reason: string }
  | { type: "request"; stepId: string; runId: string }
  | { type: "completed"; stepId: string }
  | { type: "failed"; stepId: string; reason: string }
  | { type: "stopped" };

export interface ServeSleepOptions {
  /**
   * The harness's promise that `runPrompt` withholds state-changing tools on
   * proposal-only requests (a tool-less runPrompt satisfies it). Declared on
   * the lease only when true; without it the broker refuses proposal-only
   * steps instead of running them with the harness's normal tool set (#1859).
   */
  readonly proposalOnly?: boolean;
  /** External cancellation. `stop()` is equivalent. */
  readonly signal?: AbortSignal;
  /** Long-poll window for sleep.runtime.next. */
  readonly waitMs?: number;
  /** Reserved before the broker deadline for settlement. */
  readonly settlementHeadroomMs?: number;
  readonly openRetryBaseMs?: number;
  readonly openRetryMaxMs?: number;
  readonly maxNextRpcErrors?: number;
  readonly onProgress?: (event: ServeSleepProgress) => void;
}

export interface ServeSleepHandle {
  stop(): Promise<void>;
}

const DEFAULT_WAIT_MS = 30_000;
const DEFAULT_OPEN_RETRY_BASE_MS = 2_000;
const DEFAULT_OPEN_RETRY_MAX_MS = 60_000;
const DEFAULT_MAX_NEXT_ERRORS = 5;
const PROVIDER_ID = "serve-sleep";

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(1, ms));
    timer.unref?.();
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isPositiveMs(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function failureFor(err: unknown): {
  cause: "provider_failed" | "provider_timeout";
  detail: string;
  retryAfterMs?: number;
  failureClass: "transient" | "permanent" | "unknown";
  reachedModel?: boolean;
} {
  const raw = err as { retryAfterMs?: unknown; failureClass?: unknown; reachedModel?: unknown; message?: unknown } | null;
  const detail = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 240);
  const retryAfterMs = isPositiveMs(raw?.retryAfterMs) ? Math.min(raw.retryAfterMs, 3_600_000) : undefined;
  const failureClass = raw?.failureClass === "permanent"
    ? "permanent"
    : raw?.failureClass === "transient" || retryAfterMs !== undefined
      ? "transient"
      : "unknown";
  return {
    cause: "provider_failed",
    detail: detail || "no detail",
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    failureClass,
    ...(typeof raw?.reachedModel === "boolean" ? { reachedModel: raw.reachedModel } : {}),
  };
}

export function serveSleep(
  client: AbmindClient,
  runPrompt: ServeSleepRunPrompt,
  options: ServeSleepOptions = {},
): ServeSleepHandle {
  // Sleep steps (the essential retrospective, skill-review) append to the daily
  // file on the daemon's host, which a remote harness cannot reach. A remote
  // holder would also keep the standing lease from a harness that can.
  if (!client.hasLocalTrust) {
    throw new Error("serveSleep requires a local abmind transport: sleep steps write files on the daemon host");
  }
  const controller = new AbortController();
  const signal = controller.signal;
  const waitMs = options.waitMs ?? DEFAULT_WAIT_MS;
  const headroomMs = options.settlementHeadroomMs ?? SLEEP_PROVIDER_CLEANUP_HEADROOM_MS;
  const openRetryBaseMs = options.openRetryBaseMs ?? DEFAULT_OPEN_RETRY_BASE_MS;
  const openRetryMaxMs = options.openRetryMaxMs ?? DEFAULT_OPEN_RETRY_MAX_MS;
  const maxNextRpcErrors = options.maxNextRpcErrors ?? DEFAULT_MAX_NEXT_ERRORS;
  const progress = options.onProgress;
  const external = options.signal;
  const capabilities = options.proposalOnly === true ? { proposalOnly: true } : undefined;
  let stopped = false;
  let leaseId: string | null = null;
  let openBackoff = openRetryBaseMs;

  const onExternalAbort = (): void => {
    stopped = true;
    controller.abort();
  };
  external?.addEventListener("abort", onExternalAbort, { once: true });

  const notify = (event: ServeSleepProgress): void => {
    try {
      progress?.(event);
    } catch {
      // A progress callback is host-owned; it can never break the pump.
    }
  };

  async function pump(): Promise<void> {
    let nextRpcErrors = 0;
    while (!stopped && !signal.aborted) {
      if (leaseId === null) {
        let opened: Awaited<ReturnType<AbmindClient["sleep"]["runtime"]["open"]>>;
        try {
          opened = await client.sleep.runtime.open(PROVIDER_ID, undefined, capabilities, true);
        } catch {
          opened = { status: "unavailable" };
        }
        if (stopped || signal.aborted) break;
        if (opened.status === "ok" && opened.leaseId) {
          leaseId = opened.leaseId;
          openBackoff = openRetryBaseMs;
          notify({ type: "lease_opened", leaseId });
          continue;
        }
        if (opened.status === "already_open") notify({ type: "waiting_for_lease" });
        await delay(openBackoff, signal);
        openBackoff = Math.min(openBackoff * 2, openRetryMaxMs);
        continue;
      }

      let next: Awaited<ReturnType<AbmindClient["sleep"]["runtime"]["next"]>>;
      try {
        next = await client.sleep.runtime.next(leaseId, waitMs);
      } catch {
        nextRpcErrors++;
        if (nextRpcErrors >= maxNextRpcErrors) {
          notify({ type: "lease_lost", reason: "next RPC unavailable" });
          leaseId = null;
          nextRpcErrors = 0;
          continue;
        }
        await delay(Math.min(1_000 * nextRpcErrors, 5_000), signal);
        continue;
      }
      if (stopped || signal.aborted) break;
      nextRpcErrors = 0;

      if (next.status === "closed" || next.status === "lease_expired") {
        notify({ type: "lease_lost", reason: next.status });
        leaseId = null;
        continue;
      }
      if (next.status !== "ok" || !next.completionRequest) continue;

      const request = next.completionRequest;
      notify({ type: "request", stepId: request.stepId, runId: request.runId });
      const providerDeadline = request.deadline - headroomMs;
      const remainingMs = providerDeadline - Date.now();
      if (remainingMs <= 0) {
        await failCompletion(leaseId, request.completionId, request.stepId, {
          cause: "provider_timeout",
          detail: "provider window already exhausted",
          failureClass: "transient",
          reachedModel: false,
        });
        continue;
      }

      let timer: ReturnType<typeof setTimeout> | null = null;
      const abortListener: { remove: (() => void) | null } = { remove: null };
      let result: ServeSleepPromptResult;
      try {
        const timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("provider deadline reached")), remainingMs);
          timer.unref?.();
        });
        const cancelled = new Promise<never>((_resolve, reject) => {
          if (signal.aborted) {
            reject(new Error("serveSleep stopped"));
            return;
          }
          const onAbort = (): void => reject(new Error("serveSleep stopped"));
          signal.addEventListener("abort", onAbort, { once: true });
          abortListener.remove = () => signal.removeEventListener("abort", onAbort);
        });
        result = await Promise.race([
          runPrompt({
            prompt: request.prompt,
            deadline: providerDeadline,
            proposalOnly: request.proposalOnly === true,
            signal,
          }),
          timeout,
          cancelled,
        ]);
      } catch (err) {
        if (timer) clearTimeout(timer);
        abortListener.remove?.();
        if (stopped || signal.aborted) break;
        const failure = failureFor(err);
        const timeoutLike = failure.detail.includes("provider deadline reached");
        await failCompletion(leaseId, request.completionId, request.stepId, timeoutLike
          ? { cause: "provider_timeout", detail: "provider deadline reached", failureClass: "transient", reachedModel: false }
          : failure);
        notify({ type: "failed", stepId: request.stepId, reason: failure.detail });
        continue;
      }
      if (timer) clearTimeout(timer);
      abortListener.remove?.();
      if (stopped || signal.aborted) break;

      const text = typeof result === "string" ? result : result?.text;
      if (typeof text !== "string") {
        await failCompletion(leaseId, request.completionId, request.stepId, {
          cause: "provider_failed",
          detail: "runPrompt returned no text",
          failureClass: "unknown",
          reachedModel: true,
        });
        notify({ type: "failed", stepId: request.stepId, reason: "runPrompt returned no text" });
        continue;
      }
      const rawOutcome = typeof result === "string" ? undefined : result.outcome;
      const outcome = rawOutcome === "text" || rawOutcome === "reaction"
        || rawOutcome === "no_reply" || rawOutcome === "empty"
        ? rawOutcome
        : undefined;
      try {
        const settled = outcome === undefined
          ? await client.sleep.runtime.complete(leaseId, request.completionId, text)
          : await client.sleep.runtime.complete(leaseId, request.completionId, text, outcome);
        if (settled.status === "invalid_lease" || settled.status === "run_terminal") {
          // The lease itself is gone; open a fresh standing lease.
          notify({ type: "lease_lost", reason: settled.status });
          leaseId = null;
          continue;
        }
        if (settled.status === "invalid_completion") {
          // The completion slot expired, but the lease remains serviceable.
          notify({ type: "failed", stepId: request.stepId, reason: settled.status });
          continue;
        }
        notify({ type: "completed", stepId: request.stepId });
      } catch {
        notify({ type: "lease_lost", reason: "completion settlement unavailable" });
        leaseId = null;
      }
    }
  }

  async function failCompletion(
    activeLeaseId: string,
    completionId: string,
    stepId: string,
    failure: ReturnType<typeof failureFor> | {
      cause: "aborted" | "provider_timeout";
      detail: string;
      failureClass: "transient" | "permanent" | "unknown";
      reachedModel?: boolean;
    },
  ): Promise<void> {
    try {
      await client.sleep.runtime.fail(activeLeaseId, completionId, failure.cause, {
        cause: failure.cause === "aborted" ? "aborted" : failure.cause,
        detail: failure.detail,
        failureClass: failure.failureClass,
        ...(typeof failure.reachedModel === "boolean" ? { reachedModel: failure.reachedModel } : {}),
        ...(isPositiveMs((failure as { retryAfterMs?: unknown }).retryAfterMs)
          ? { retryAfterMs: (failure as { retryAfterMs: number }).retryAfterMs }
          : {}),
      });
    } catch {
      notify({ type: "lease_lost", reason: "failure settlement unavailable" });
      leaseId = null;
    }
  }

  const done = pump().catch(() => {
    // The pump only throws on an unexpected library fault; stop() reports it
    // through the handle instead of leaking a floating rejection.
  }).finally(async () => {
    const finalLease = leaseId;
    leaseId = null;
    if (finalLease !== null) {
      try {
        await client.sleep.runtime.close(finalLease);
      } catch {
        // Best effort: the daemon may already be gone.
      }
    }
    external?.removeEventListener("abort", onExternalAbort);
    notify({ type: "stopped" });
  });

  return {
    async stop(): Promise<void> {
      stopped = true;
      controller.abort();
      // Closing the standing lease wakes any in-flight long poll promptly.
      const current = leaseId;
      if (current !== null) {
        try {
          await client.sleep.runtime.close(current);
        } catch {
          // Best effort; the pump's finally also attempts close.
        }
      }
      await done;
    },
  };
}
