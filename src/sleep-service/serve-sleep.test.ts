/**
 * #1968 — serveSleep: standing lease, completion pump, bounded settlement,
 * busy retry hint, and stop.
 */
import { describe, it, expect, vi } from "vitest";
import type { AbmindClient } from "../abmind-client.js";
import { serveSleep } from "./serve-sleep.js";

async function until(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("condition not reached");
    await new Promise((r) => setTimeout(r, 5));
  }
}

function fakeClient(completionText: string, deadlineOffsetMs = 60_000): {
  client: AbmindClient;
  open: ReturnType<typeof vi.fn>;
  next: ReturnType<typeof vi.fn>;
  complete: ReturnType<typeof vi.fn>;
  fail: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
} {
  let nextCall = 0;
  const waiters: Array<(value: { status: string }) => void> = [];
  const open = vi.fn(async () => ({ status: "ok", leaseId: "lease-1", expiresAt: Date.now() + 60_000 }));
  const next = vi.fn(async () => {
    nextCall++;
    if (nextCall === 1) {
      return {
        status: "ok",
        completionRequest: {
          completionId: "c1",
          runId: "run-1",
          stepId: "step-1",
          prompt: "summarize",
          deadline: Date.now() + deadlineOffsetMs,
          proposalOnly: true,
        },
      };
    }
    return await new Promise((resolve) => { waiters.push(resolve); });
  });
  const complete = vi.fn(async () => ({ status: "ok" }));
  const fail = vi.fn(async () => ({ status: "ok" }));
  const close = vi.fn(async () => {
    for (const waiter of waiters.splice(0)) waiter({ status: "closed" });
    return { status: "ok" };
  });
  const client = {
    hasLocalTrust: true,
    sleep: { runtime: { open, next, complete, fail, close } },
  } as unknown as AbmindClient;
  void completionText;
  return { client, open, next, complete, fail, close };
}

describe("#1968 serveSleep", () => {
  it("opens a standing lease, declares proposal-only only when the harness does, and completes a request", async () => {
    const fake = fakeClient("answer");
    const handle = serveSleep(fake.client, async () => "answer", { waitMs: 50, proposalOnly: true });
    await until(() => fake.complete.mock.calls.length === 1);
    expect(fake.open).toHaveBeenCalledWith("serve-sleep", undefined, { proposalOnly: true }, true);
    expect(fake.complete).toHaveBeenCalledWith("lease-1", "c1", "answer");
    await handle.stop();
    expect(fake.close).toHaveBeenCalled();

    // #1859: an undeclared harness never claims the proposal-only fence.
    const undeclared = fakeClient("answer");
    const plain = serveSleep(undeclared.client, async () => "answer", { waitMs: 50 });
    await until(() => undeclared.open.mock.calls.length === 1);
    expect(undeclared.open).toHaveBeenCalledWith("serve-sleep", undefined, undefined, true);
    await plain.stop();
  });

  it("fails a busy completion with its bounded retryAfterMs hint", async () => {
    const fake = fakeClient("ignored");
    const busy = Object.assign(new Error("busy"), { retryAfterMs: 9_000, failureClass: "transient" });
    const handle = serveSleep(fake.client, async () => { throw busy; }, { waitMs: 50 });
    await until(() => fake.fail.mock.calls.length === 1);
    const failure = fake.fail.mock.calls[0]![3] as { retryAfterMs?: number; failureClass?: string };
    expect(failure.retryAfterMs).toBe(9_000);
    expect(failure.failureClass).toBe("transient");
    await handle.stop();
  });

  it("settles a deadline miss as a transient not-reached failure", async () => {
    const fake = fakeClient("ignored", 1_000);
    const handle = serveSleep(fake.client, async () => "never called", { waitMs: 50, settlementHeadroomMs: 30_000 });
    await until(() => fake.fail.mock.calls.length === 1);
    const failure = fake.fail.mock.calls[0]![3] as { cause?: string; reachedModel?: boolean };
    expect(failure.cause).toBe("provider_timeout");
    expect(failure.reachedModel).toBe(false);
    await handle.stop();
  });

  it("refuses a remote client before it can hold the lease", () => {
    const fake = fakeClient("answer");
    const remote = { ...fake.client, hasLocalTrust: false } as unknown as AbmindClient;
    expect(() => serveSleep(remote, async () => "answer", { waitMs: 50 })).toThrow(/local abmind transport/);
    expect(fake.open).not.toHaveBeenCalled();
  });
});
