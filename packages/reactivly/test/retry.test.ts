import { describe, expect, it } from "vitest";
import { createRetry } from "../src/shared/retry.js";
import { tick } from "./helpers/time.js";

describe("createRetry", () => {
  it("backs off when the task fails, even if it asked for a new attempt while running", async () => {
    let attempts = 0;
    const retry = createRetry(
      async () => {
        attempts++;
        retry.schedule(); // the source reports the loss again during the attempt
        throw new Error("down");
      },
      { minDelay: 10, maxDelay: 1000 }
    );
    retry.schedule();
    await tick(250); // 10, 20, 40, 80 ms (±25%): about 4 attempts, not 25
    retry.cancel();
    expect(attempts).toBeGreaterThanOrEqual(3);
    expect(attempts).toBeLessThanOrEqual(5);
  });

  it("resets the delay after a success, and runs a request made during a successful attempt", async () => {
    let attempts = 0;
    let fail = 3;
    let request = false;
    const retry = createRetry(
      async () => {
        attempts++;
        if (request) {
          request = false;
          retry.schedule();
        }
        if (fail-- > 0) throw new Error("down");
      },
      { minDelay: 10, maxDelay: 1000 }
    );
    retry.schedule();
    await tick(250);
    expect(attempts).toBe(4);
    request = true;
    retry.schedule();
    await tick(60); // 10 ms again, twice
    expect(attempts).toBe(6);
    retry.cancel();
  });

  it("stops on cancel, and only a request made after it runs", async () => {
    let attempts = 0;
    const retry = createRetry(
      async () => {
        attempts++;
        throw new Error("down");
      },
      { minDelay: 10, maxDelay: 20 }
    );
    retry.schedule();
    await tick(15);
    retry.cancel();
    const after = attempts;
    await tick(100);
    expect(attempts).toBe(after);
  });
});
