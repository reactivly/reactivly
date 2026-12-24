import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { liveStream, type LiveState } from "../src/index.js";
import { watchFile } from "../src/fs/index.js";
import { settle } from "./helpers/time.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "reactivly-fs-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const values = (states: LiveState<string>[]) =>
  states.flatMap((s) => (s.status === "ready" ? [s.value] : [])).filter((v, i, a) => v !== a[i - 1]);

describe("watchFile", () => {
  it("emits the content, then every change, including atomic replacements", async () => {
    const file = join(dir, "data.txt");
    await writeFile(file, "one");
    const content = watchFile(file);
    const ctrl = new AbortController();
    const states: LiveState<string>[] = [];
    const done = (async () => {
      for await (const s of liveStream(content, { signal: ctrl.signal })) states.push(s);
    })();

    await settle(100);
    await writeFile(file, "two");
    await settle(200);
    await writeFile(join(dir, "tmp"), "three");
    await rename(join(dir, "tmp"), file);
    await settle(200);
    await writeFile(file, "four");
    await settle(200);
    ctrl.abort();
    await done;

    expect(states[0]).toEqual({ status: "loading" });
    expect(values(states)).toEqual(["one", "two", "three", "four"]);
  });

  it("recovers when a deleted file comes back", async () => {
    const file = join(dir, "data.txt");
    await writeFile(file, "one");
    const content = watchFile(file, { reconnect: { minDelay: 20, maxDelay: 80 } });
    const ctrl = new AbortController();
    const states: LiveState<string>[] = [];
    const done = (async () => {
      for await (const s of liveStream(content, { signal: ctrl.signal })) states.push(s);
    })();
    await settle(100);
    await rm(file);
    await settle(300);
    expect(states.at(-1)).toMatchObject({ status: "error", value: "one" });
    await writeFile(file, "two");
    await settle(300);
    expect(states.at(-1)).toEqual({ status: "ready", value: "two", refreshing: false });
    await writeFile(file, "three"); // watched again
    await settle(200);
    ctrl.abort();
    await done;
    expect(values(states)).toEqual(["one", "two", "three"]);
  });

  it("reports a missing file as an error", async () => {
    const content = watchFile(join(dir, "missing.txt"));
    const ctrl = new AbortController();
    const states: LiveState<string>[] = [];
    const done = (async () => {
      for await (const s of liveStream(content, { signal: ctrl.signal })) states.push(s);
    })();
    await settle(50);
    ctrl.abort();
    await done;
    expect(states.at(-1)?.status).toBe("error");
  });
});
