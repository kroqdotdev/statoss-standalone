import { describe, expect, it } from "vitest";
import { limiter } from "../../prober/limit.mjs";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

describe("prober limiter", () => {
  it("runs no more than the cap at once, in queue order", async () => {
    const limit = limiter(2);
    let running = 0;
    let peak = 0;
    const started: number[] = [];
    const task = (n: number) =>
      limit(async () => {
        started.push(n);
        running++;
        peak = Math.max(peak, running);
        await tick();
        running--;
        return n;
      });
    const results = await Promise.all([1, 2, 3, 4, 5].map(task));
    expect(results).toEqual([1, 2, 3, 4, 5]);
    expect(peak).toBe(2);
    expect(started).toEqual([1, 2, 3, 4, 5]);
  });

  it("frees the slot when a task throws", async () => {
    const limit = limiter(1);
    await expect(
      limit(async () => {
        throw new Error("no");
      }),
    ).rejects.toThrow("no");
    await expect(limit(async () => "next")).resolves.toBe("next");
  });

  it("does not limit below one", async () => {
    const limit = limiter(0);
    let running = 0;
    let peak = 0;
    await Promise.all(
      [1, 2, 3].map(() =>
        limit(async () => {
          running++;
          peak = Math.max(peak, running);
          await tick();
          running--;
        }),
      ),
    );
    expect(peak).toBe(3);
  });
});
