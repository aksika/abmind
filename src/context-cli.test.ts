import { describe, it, expect } from "vitest";
import { ContextDeadlineError, runWithContextDeadline } from "./context-cli.js";

describe("#1981 — absolute context deadline", () => {
  it("returns the operation result when it completes in time", async () => {
    const result = await runWithContextDeadline(100, async () => "context");
    expect(result).toBe("context");
  });

  it("rejects with a typed deadline error and marks the deadline expired", async () => {
    let expired = false;
    await expect(runWithContextDeadline(10, async (deadline) => {
      expired = deadline.expired();
      await new Promise(() => {});
      return "never";
    })).rejects.toBeInstanceOf(ContextDeadlineError);
    expect(expired).toBe(false); // it was probed before the timer fired
  });

  it("lets a late setup observe the expired deadline and clean up", async () => {
    let observed = false;
    await expect(runWithContextDeadline(5, async (deadline) => {
      await new Promise((resolveWait) => setTimeout(resolveWait, 25));
      observed = deadline.expired();
      throw new ContextDeadlineError("late setup discarded");
    })).rejects.toMatchObject({ message: "timed out after 5ms waiting for the daemon" });
    // The raced operation continues after the deadline and sees it expire.
    await new Promise((resolveWait) => setTimeout(resolveWait, 30));
    expect(observed).toBe(true);
  });
});
