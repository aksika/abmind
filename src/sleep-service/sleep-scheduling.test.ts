/**
 * #1968 — owner-side sleep scheduling rules: standing leases, the 24 h due
 * rule, catch-up, automatic resume, the loop guard, and cancellation.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SleepCoordinator } from "./sleep-coordinator.js";

interface RunCall {
  mode: string;
  level?: string;
  fresh?: boolean;
}

function makeCoordinator(nowRef: { value: number }): {
  coordinator: SleepCoordinator;
  calls: RunCall[];
  resolve: (result: { status: string; resumable: boolean }) => void;
} {
  const calls: RunCall[] = [];
  let resolver: (result: { status: string; resumable: boolean }) => void = () => {};
  const coordinator = new SleepCoordinator(undefined, { now: () => nowRef.value });
  coordinator.registerServices({
    startSleep: (mode, level, fresh) => {
      calls.push({ mode, ...(level !== undefined ? { level } : {}), ...(fresh !== undefined ? { fresh } : {}) });
      return new Promise((resolve) => { resolver = resolve; });
    },
  });
  return { coordinator, calls, resolve: (result) => resolver(result) };
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
});

describe("#1968 SleepCoordinator scheduling", () => {
  it("a standing lease catches up a run that is due", () => {
    const now = { value: 1_000_000 };
    const { coordinator, calls } = makeCoordinator(now);
    expect(coordinator.openRuntimeLease("harness", { proposalOnly: true }, true).status).toBe("ok");
    expect(calls).toEqual([{ mode: "scheduled", fresh: false }]);
    coordinator.shutdown();
  });

  it("a per-run lease never triggers scheduling", () => {
    const now = { value: 1_000_000 };
    const { coordinator, calls } = makeCoordinator(now);
    expect(coordinator.openRuntimeLease("old-host").status).toBe("ok");
    expect(calls).toEqual([]);
    coordinator.shutdown();
  });

  it("refuses a fresh scheduled run inside 24 h, then starts it after the window", async () => {
    const now = { value: 1_000_000 };
    const { coordinator, calls, resolve } = makeCoordinator(now);
    coordinator.start("manual");
    resolve({ status: "completed", resumable: false });
    await settle();

    const first = coordinator.openRuntimeLease("harness", undefined, true);
    expect(first.status).toBe("ok");
    expect(calls).toEqual([{ mode: "manual" }]);
    if (first.leaseId) coordinator.runtimeBroker.close(first.leaseId);

    now.value += 60 * 60_000;
    const second = coordinator.openRuntimeLease("harness", undefined, true);
    expect(calls).toEqual([{ mode: "manual" }]);
    if (second.leaseId) coordinator.runtimeBroker.close(second.leaseId);

    now.value += 24 * 60 * 60_000;
    coordinator.openRuntimeLease("harness", undefined, true);
    expect(calls.map((c) => c.mode)).toEqual(["manual", "scheduled"]);
    coordinator.shutdown();
  });

  it("resumes an interrupted run at once on the next standing lease, then guards the loop", async () => {
    const now = { value: 2_000_000 };
    const { coordinator, calls, resolve } = makeCoordinator(now);
    coordinator.start("scheduled");
    resolve({ status: "failed", resumable: true });
    await settle();

    const first = coordinator.openRuntimeLease("harness", undefined, true);
    expect(first.status).toBe("ok");
    expect(calls.map((c) => c.mode)).toEqual(["scheduled", "resume"]);
    resolve({ status: "failed", resumable: true });
    await settle();
    if (first.leaseId) coordinator.runtimeBroker.close(first.leaseId);

    // The run just resumed automatically failed again: no second automatic
    // resume in a row, and the 24 h window has not elapsed.
    coordinator.openRuntimeLease("harness", undefined, true);
    expect(calls.map((c) => c.mode)).toEqual(["scheduled", "resume"]);
    coordinator.shutdown();
  });

  it("never resumes a cancelled run automatically; explicit resume still works", async () => {
    const now = { value: 3_000_000 };
    const { coordinator, calls, resolve } = makeCoordinator(now);
    coordinator.start("manual");
    resolve({ status: "cancelled", resumable: true });
    await settle();

    const lease = coordinator.openRuntimeLease("harness", undefined, true);
    expect(lease.status).toBe("ok");
    expect(calls.map((c) => c.mode)).toEqual(["manual"]);

    expect(coordinator.resume().status).toBe("accepted");
    expect(calls.map((c) => c.mode)).toEqual(["manual", "resume"]);
    coordinator.shutdown();
  });

  it("marks a due run at the timer when no harness is connected, then starts it on connect", async () => {
    vi.useFakeTimers();
    const now = { value: 4_000_000 };
    const { coordinator, calls, resolve } = makeCoordinator(now);
    coordinator.start("manual");
    resolve({ status: "completed", resumable: false });
    await settle();

    now.value += 24 * 60 * 60_000;
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);

    coordinator.openRuntimeLease("harness", undefined, true);
    expect(calls.map((c) => c.mode)).toEqual(["manual", "scheduled"]);
    coordinator.shutdown();
  });

  it("a standing lease survives run end, and a due start resumes a run that suspended while it stayed connected", async () => {
    // Real clock with a short interval: the standing lease must stay live
    // across the due timer, so lease time is not faked.
    const calls: string[] = [];
    let resolver: (result: { status: string; resumable: boolean }) => void = () => {};
    const coordinator = new SleepCoordinator(undefined, { scheduleIntervalMs: 40 });
    coordinator.registerServices({
      startSleep: (mode) => {
        calls.push(mode);
        return new Promise((resolve) => { resolver = resolve; });
      },
    });
    const open = coordinator.openRuntimeLease("harness", undefined, true);
    if (!open.leaseId) throw new Error("expected lease");
    expect(calls).toEqual(["scheduled"]);
    resolver({ status: "partial", resumable: true });
    await settle();
    // Standing: the run's end does not close the lease.
    expect(await coordinator.runtimeBroker.next(open.leaseId, 0)).toEqual({ status: "no_request", heartbeat: true });
    // The holder stayed connected, so no acquisition resumed it; the due start does.
    const started = Date.now();
    while (calls.length < 2 && Date.now() - started < 2_000) await new Promise((r) => setTimeout(r, 10));
    expect(calls).toEqual(["scheduled", "resume"]);
    coordinator.shutdown();
  });

  it("never auto-resumes a sidecar run without a run identity or with an unsupported format", () => {
    const dir = mkdtempSync(join(tmpdir(), "sleep-sched-"));
    try {
      for (const [name, sidecar] of [
        ["no-run-id", { attemptedAt: 1, finishedAt: 2, status: "failed", resumable: true, formatVersion: 2 }],
        ["bad-format", { runId: "r1", attemptedAt: 1, finishedAt: 2, status: "failed", resumable: true, formatVersion: 3 }],
      ] as const) {
        const path = join(dir, `${name}.json`);
        writeFileSync(path, JSON.stringify(sidecar), "utf-8");
        const calls: string[] = [];
        // Within 24 h of the sidecar's finish, so only a resume could start.
        const coordinator = new SleepCoordinator(path, { now: () => 3 });
        coordinator.registerServices({ startSleep: (mode) => { calls.push(mode); return new Promise(() => {}); } });
        coordinator.openRuntimeLease("harness", undefined, true);
        expect(calls, name).toEqual([]);
        coordinator.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a busy harness's retryAfterMs hint survives the broker failure path", async () => {
    const now = { value: 5_000_000 };
    const { coordinator } = makeCoordinator(now);
    const open = coordinator.openRuntimeLease("harness", { proposalOnly: true }, true);
    expect(open.status).toBe("ok");
    if (!open.leaseId) throw new Error("expected lease");
    // A run is already active from catch-up; settle it so the next check is
    // only about the broker's normalization.
    expect(coordinator.getStatus().state).toBe("running");
    const completion = coordinator.runtimeBroker.queueCompletion("run-1", "step-1", "prompt");
    expect(completion.status).toBe("queued");
    if (completion.status !== "queued") throw new Error("expected queued completion");
    const failure = coordinator.runtimeBroker
      .waitForCompletion(completion.completionId, new AbortController().signal)
      .catch((err: unknown) => err);
    expect(coordinator.runtimeBroker.fail(open.leaseId, completion.completionId, "provider_failed", {
      cause: "provider_failed",
      detail: "busy",
      retryAfterMs: 12_345,
      failureClass: "transient",
    })).toEqual({ status: "ok" });
    const err = await failure;
    expect((err as { failure?: { retryAfterMs?: number } }).failure?.retryAfterMs).toBe(12_345);
    coordinator.shutdown();
  });
});
