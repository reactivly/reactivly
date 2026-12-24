// Payload of `live(fn, { patch })` against whole values, on a realistic list. No database: a
// signal holds the rows, read either through a keyed projection (unchanged rows keep their
// reference) or directly as fresh objects each time (what a query returns).
//
//   tsx src/patches.ts [rows=1000] [updates=20]
//
// For each kind of change, the bytes sent (JSON, as tRPC and oRPC send it) and the server time
// per update, patches against whole values.
import { createProjection, createSignal, flush } from "@solidjs/signals";
import { liveStream } from "@reactivly/core";

const size = Number(process.argv[2] ?? 1000);
const updates = Number(process.argv[3] ?? 20);

interface Post {
  id: number;
  title: string;
  author: { id: number; name: string };
  status: "draft" | "published";
  tags: string[];
  comments: number;
  createdAt: string;
  updatedAt: string;
}

let nextId = 1;
const post = (): Post => {
  const id = nextId++;
  const at = new Date(Date.UTC(2026, 0, 1) + id * 60_000).toISOString();
  return {
    id,
    title: `Post number ${id}: a title of a realistic length`,
    author: { id: id % 50, name: `Author ${id % 50}` },
    status: id % 3 ? "published" : "draft",
    tags: ["solid", "signals", id % 2 ? "trpc" : "orpc"],
    comments: id % 17,
    createdAt: at,
    updatedAt: at,
  };
};

type Change = (rows: Post[], i: number) => Post[];
const touch = (p: Post, i: number): Post => ({ ...p, comments: p.comments + 1, updatedAt: new Date(i).toISOString() });
const changes: Record<string, Change> = {
  "update 1 row": (rows, i) => rows.map((p, j) => (j === i % rows.length ? touch(p, i) : p)),
  "insert 1 row": (rows) => [post(), ...rows.slice(0, -1)], // newest first, fixed page size
  "delete 1 row": (rows, i) => [...rows.slice(0, i % rows.length), ...rows.slice((i % rows.length) + 1), post()],
  "update 10 rows": (rows, i) => {
    // min(10, length) distinct rows, spread over the list
    const step = Math.max(1, Math.floor(rows.length / 10));
    const picked = new Set(Array.from({ length: Math.min(10, rows.length) }, (_, k) => (i + k * step) % rows.length));
    return rows.map((p, j) => (picked.has(j) ? touch(p, i) : p));
  },
  "move 1 row to the top": (rows, i) => {
    const j = (i * 7) % rows.length;
    return [touch(rows[j]!, i), ...rows.slice(0, j), ...rows.slice(j + 1)];
  },
  "reverse the order": (rows) => [...rows].reverse(),
};

const tick = () => new Promise((r) => setTimeout(r));

async function measure(change: Change, fresh: boolean, keyed: boolean) {
  nextId = 1;
  let rows = Array.from({ length: size }, post);
  const [source, setSource] = createSignal(rows);
  const projection = createProjection<Post[]>(() => source(), [], { key: "id" });
  const read = fresh ? () => structuredClone(source()) : () => projection;
  const gen = keyed ? liveStream(read, { patch: "id" }) : liveStream(read);
  await gen.next(); // the whole list: the same in both modes
  let bytes = 0;
  let patches = 0;
  let whole = 0;
  // Computed before the clock starts. A change that leaves the same content (reversing one row)
  // is dropped: `live` sends nothing for it with `patch`, so waiting for it would never end.
  const steps: Post[][] = [];
  for (let i = 1; i <= updates; i++) {
    const after = change(rows, i);
    if (JSON.stringify(after) !== JSON.stringify(rows)) steps.push(after);
    rows = after;
  }
  const start = process.hrtime.bigint();
  for (const step of steps) {
    setSource(step);
    flush();
    const { value } = await gen.next();
    if (value?.status === "patch") patches++;
    else whole++;
    bytes += JSON.stringify(value).length;
  }
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  await gen.return();
  await tick();
  const sent = Math.max(1, steps.length);
  return { bytes: bytes / sent, ms: ms / sent, patches, whole };
}

const full = JSON.stringify(Array.from({ length: size }, post)).length;
console.log(`${size} rows, ${(full / 1024).toFixed(1)} KB as JSON; ${updates} updates per line\n`);
console.log("| change | read | whole value | patch | saved | server time per update (whole / patch) |");
console.log("|---|---|---|---|---|---|");
const kb = (n: number) => (n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${Math.round(n)} B`);
for (const [name, change] of Object.entries(changes))
  for (const fresh of [false, true]) {
    const whole = await measure(change, fresh, false);
    const patched = await measure(change, fresh, true);
    if (!whole.bytes) {
      console.log(`| ${name} | ${fresh ? "fresh rows" : "projection"} | no change | | | |`);
      continue;
    }
    const fallback = patched.whole ? ` (${patched.whole} sent whole)` : "";
    console.log(
      `| ${name} | ${fresh ? "fresh rows" : "projection"} | ${kb(whole.bytes)} | ${kb(patched.bytes)}${fallback} | ` +
        `${(100 * (1 - patched.bytes / whole.bytes)).toFixed(1)}% | ${whole.ms.toFixed(2)} / ${patched.ms.toFixed(2)} ms |`
    );
  }
