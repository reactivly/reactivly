// A long list followed page by page: one live subscription per page, one list for the UI.
import type { LiveError } from "../core/protocol.js";
import { liveSource, type LiveClientSource, type LiveClientState, type LiveTopic } from "./live-client.js";
import { same } from "./same.js";

/**
 * What the procedure of an infinite list takes, among others. The list is sorted by cursor, the first
 * page at the top:
 *
 * - `after`: only the rows from this cursor up, **included, and all of them** (no limit);
 * - `before`: only the rows below this cursor, excluded;
 * - without `after`, the first `pageSize` rows of what is left.
 */
export interface LiveRange {
  after?: unknown;
  before?: unknown;
}

type Others<I> = Omit<I, "after" | "before">;

export type LiveInfiniteOptions<I extends LiveRange, Row> = {
  /**
   * The cursor of a row: unique, and never changing for a row. The procedure sorts by it. Read once, when the
   * list starts, as `pageSize`.
   */
  cursor: (row: Row) => NonNullable<I["after"]>;
  /** How many rows the procedure gives without `after`: fewer means the end of the list. */
  pageSize: number;
} & (Record<never, never> extends Others<I> ? { /** The rest of the input. */ input?: Others<I> } : { /** The rest of the input. */ input: Others<I> });

export interface LiveInfiniteState<Row> {
  /** The rows of all the pages, in order. The same array until it changes. */
  items: readonly Row[];
  /** `loading` until the first page; then the worst of the pages: `error` or `lost`, else `ready`. */
  status: LiveClientState<unknown>["status"];
  error?: LiveError;
  /** Some rows may be out of date, or missing: a page is interrupted, or has yet to catch up with many new rows. */
  stale: boolean;
  /** There may be rows below. */
  hasMore: boolean;
  /** The page asked for by `loadMore` is on its way. */
  loadingMore: boolean;
}

export interface LiveInfiniteStore<Row> {
  get(): LiveInfiniteState<Row>;
  /** Calls `listener` after each change. Subscribed to the server while there is a listener. */
  subscribe(listener: () => void): () => void;
  /** Follows one more page. Does nothing while the last one loads, or when there is nothing below. */
  loadMore(): void;
}

interface Page<Row> {
  readonly range: LiveRange;
  readonly source: LiveClientSource<Row[]>;
  state: LiveClientState<Row[]>;
  /** The last rows received, or those of the page this one replaces until it answers. */
  rows: Row[] | undefined;
  /** Rows may be missing, or out of date, until the next ones received. */
  behind: boolean;
  /** The current subscription, `undefined` when there is none: what a previous one still says is ignored. */
  turn: object | undefined;
  stop: (() => void) | undefined;
}

export const loadingInfinite: LiveInfiniteState<never> = {
  items: [],
  status: "loading",
  stale: false,
  hasMore: false,
  loadingMore: false,
};

/**
 * Follows a list page by page. A page has a limit until it is full. It is then closed: it follows every
 * row down to the last one it had, so a new row at the top pushes none out. The pages touch and never
 * overlap: a row inserted or deleted anywhere makes no gap and no duplicate. In React, use `useLiveInfinite`.
 */
export function createLiveInfiniteStore<I extends LiveRange, Row>(
  procedure: LiveTopic<I, Row[]>,
  options: LiveInfiniteOptions<NoInfer<I>, NoInfer<Row>>
): LiveInfiniteStore<Row> {
  const { cursor, pageSize, input } = options;
  const listeners = new Set<() => void>();

  const createPage = (range: LiveRange, rows?: Row[], behind = false): Page<Row> => ({
    range,
    source: procedure[liveSource]({ ...input, ...range } as unknown as I),
    state: { status: "loading" },
    rows,
    behind,
    turn: undefined,
    stop: undefined,
  });
  let pages = [createPage({})];
  /** The client may restart, maybe for another account: neither the rows nor the cursors are kept then. */
  const restarts = () => pages[0]!.source.restarts();
  let restart = restarts();
  let state: LiveInfiniteState<Row> = loadingInfinite;

  const compute = (): LiveInfiniteState<Row> => {
    const last = pages.at(-1)!;
    const lists = pages.map((page) => page.rows ?? []);
    const items = lists.length === 1 ? lists[0]! : lists.flat();
    const kept = items.length === state.items.length && items.every((row, i) => row === state.items[i]);
    const states = pages.map((page) => page.state);
    const failed = states.find((one) => one.status === "lost") ?? states.find((one) => one.status === "error");
    return {
      items: kept ? state.items : items,
      status: failed?.status ?? (pages[0]!.rows ? "ready" : "loading"),
      ...(failed?.error && { error: failed.error }),
      stale: pages.some((page) => page.rows !== undefined && (page.behind || page.state.stale === true)),
      hasMore: last.range.after !== undefined,
      loadingMore: pages.length > 1 && last.rows === undefined && last.state.status === "loading",
    };
  };
  const update = () => {
    const next = compute();
    const changed = (Object.keys({ ...state, ...next }) as (keyof typeof next)[]).some((key) => next[key] !== state[key]);
    if (!changed) return;
    state = next;
    for (const listener of [...listeners]) listener();
  };

  const receive = (page: Page<Row>, next: LiveClientState<Row[]>) => {
    if (next.status === "loading") return; // followed again: what is shown stays meanwhile
    page.state = next;
    const { value } = next;
    if (!value) return void (page.behind = true); // failed before it answered
    const shown = page.rows;
    page.rows = value;
    page.behind = false;
    if (page.range.after !== undefined || value.length < pageSize) return;
    // Full: closed at its last row, or at the one it had if several new rows have just pushed it out.
    const end = cursor(value.at(-1)!);
    const had = shown?.length ? cursor(shown.at(-1)!) : undefined;
    const pushed = had !== undefined && !value.some((row) => same(cursor(row), had));
    // The rows shown stay until those of the closed page.
    const closed = createPage({ ...page.range, after: pushed ? had : end }, pushed ? shown : value, pushed);
    pages = pages.map((one) => (one === page ? closed : one));
    start(closed);
    stop(page);
  };
  const start = (page: Page<Row>) => {
    const turn = (page.turn = {});
    const told = (change: () => void) => () => {
      if (page.turn !== turn) return;
      change();
      update();
    };
    const off = page.source.follow(
      (next) => told(() => receive(page, next))(),
      told(() => {
        reset();
        start(pages[0]!);
      }),
      told(() => (page.behind = true))
    );
    // Stopped, or started again, by what it said at once.
    if (page.turn === turn) page.stop = off;
    else off();
  };
  const stop = (page: Page<Row>) => {
    const off = page.stop;
    page.turn = page.stop = undefined;
    off?.();
  };
  const reset = () => {
    const old = pages;
    pages = [createPage({})];
    restart = restarts();
    old.forEach(stop);
  };

  return {
    get: () => (restart === restarts() ? state : loadingInfinite),
    subscribe(listener) {
      const mine = () => listener(); // the same function may listen twice
      listeners.add(mine);
      if (listeners.size === 1) {
        if (restart !== restarts()) reset();
        // Starting one may replace the others, or make every listener leave.
        for (const page of [...pages]) if (listeners.size > 0 && pages.includes(page) && !page.turn) start(page);
        update();
      }
      return () => {
        if (listeners.delete(mine) && listeners.size === 0) pages.forEach(stop);
      };
    },
    loadMore() {
      const { after } = pages.at(-1)!.range;
      if (listeners.size === 0 || after === undefined || restart !== restarts()) return;
      const next = createPage({ before: after });
      pages = [...pages, next];
      start(next);
      update();
    },
  };
}
