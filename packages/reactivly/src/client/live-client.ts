// Follows live subscriptions over any transport: one connection for the page, updates applied in
// order, subscriptions started again when they end.
import type { LiveError, LiveState, LiveUpdate } from "../core/protocol.js";
import { applyLiveUpdate } from "./apply.js";
import { same } from "./same.js";

/**
 * A `LiveState` as a client gives it, with what only the client knows: `stale`, and the status `lost`.
 * `value`, `error` and `stale` can be read whatever the status: `undefined` when there is none.
 */
export type LiveClientState<T> =
  | { status: "loading"; value?: undefined; error?: undefined; stale?: undefined }
  | {
      status: "ready";
      value: T;
      refreshing: boolean;
      error?: undefined;
      /**
       * The value was received before the subscription was interrupted, so it may be out of date. Gone
       * with the first value received since, even the same one.
       */
      stale?: true;
    }
  | {
      /**
       * `error`: the procedure answered with an error, which comes from what it reads. `lost`: the
       * subscription itself failed (connection, refusal by a middleware), and starts again unless
       * `retry.when` gave up.
       */
      status: "error" | "lost";
      error: LiveError;
      value?: T;
      /** As above: `value` was received before the interruption. */
      stale?: true;
    };

/** What a subscription reports to. Pass it as is to tRPC's `subscribe(input, on)`. */
export interface LiveSubscriber<T> {
  /** Aborted when the subscription is no longer wanted. */
  readonly signal: AbortSignal;
  readonly onData: (update: LiveUpdate<T>) => void;
  readonly onError: (error: unknown) => void;
  readonly onComplete: () => void;
  /**
   * For a transport that resumes subscriptions by itself, as tRPC: `connecting` when the connection is
   * cut. Without it, a cut is not seen, and the value is not `stale`.
   */
  readonly onConnectionStateChange: (connection: { readonly state: string; readonly error?: unknown }) => void;
}

/** What starts a subscription returns: tRPC's `{ unsubscribe }`, or a stream (oRPC). */
export type LiveSubscription<T> =
  | { unsubscribe(): void }
  | AsyncIterable<LiveUpdate<T>>
  | PromiseLike<AsyncIterable<LiveUpdate<T>>>;

export interface LiveClientRetry {
  /** First delay before starting an ended subscription again, in ms. Defaults to 1000. */
  minDelay?: number;
  /** The delay doubles at each failure in a row, up to this, in ms. Defaults to 30 000. */
  maxDelay?: number;
  /** `false` gives up on this error: the subscription waits for `restart()`. Always retries by default. */
  when?: (error: unknown) => boolean;
}

export interface LiveClientOptions<C> {
  /**
   * Opens the connection shared by every subscription; its result is given to each of them.
   * Called when the first one starts, and after `restart()`. `lost` is for a transport that does
   * not reconnect by itself (a bare WebSocket): call it when the connection is gone, and the
   * subscriptions start again on a new one. tRPC's WebSocket client reconnects: no need there.
   */
  connect: (lost: () => void) => C;
  /** Closes the connection. */
  close?: (connection: C) => unknown;
  /** How long the connection stays open with nothing to follow, in ms. Defaults to 5000. */
  idle?: number;
  /** When a subscription ends (refused, failed, completed by the server), it starts again. */
  retry?: LiveClientRetry;
}

/** What any `live()` procedure sends, whole states or patches. */
export type AnyLiveUpdate = LiveState<unknown> | { status: "patch" };

/** The value a live procedure follows, from the type of what it sends. */
export type LiveValue<U> = U extends { status: "ready"; value?: infer T } ? T : never;

/**
 * What starts a subscription to a `live()` procedure: `api.posts.subscribe` with tRPC, `api.posts`
 * with oRPC.
 */
export type LiveProcedure<I = never> = (
  input: I,
  on: Omit<LiveSubscriber<never>, "onData"> & { readonly onData: (update: AnyLiveUpdate) => void }
) => { unsubscribe(): void } | AsyncIterable<AnyLiveUpdate> | PromiseLike<AsyncIterable<AnyLiveUpdate>>;

/** What a procedure sends: what its stream gives, or what `onData` gets where tRPC has no stream. */
type Sent<P> = P extends (...args: never) => AsyncIterable<infer U> | PromiseLike<AsyncIterable<infer U>>
  ? U
  : P extends (input: never, on: infer On extends { onData?: unknown }) => unknown
    ? NonNullable<On["onData"]> extends (update: infer U) => void
      ? U
      : never
    : never;

/** A live procedure and its input, on the connection of a client. For `useLive` and `createLiveStore`. */
export interface LiveClientSource<T> {
  /** Identifies the client, the procedure and its input: another key is another subscription. */
  readonly queryKey: readonly unknown[];
  /** `false` subscribes to nothing: the state stays `loading`. */
  readonly enabled?: boolean;
  /**
   * As `follow` of the client. `onRestart` is called when it restarts: every value is to be forgotten.
   * `onLost` when it is cut before its first value: one kept from a previous `follow` is stale.
   */
  readonly follow: (onState: (state: LiveClientState<T>) => void, onRestart: () => void, onLost: () => void) => () => void;
  /** The state already received for this key, if something follows it now. */
  readonly current: () => LiveClientState<T> | undefined;
  /** How many times the client restarted: a value kept from before belongs to another account. */
  readonly restarts: () => number;
}

/** What a `LiveTopic` holds. `Symbol.for`: the same one if the package is loaded twice. */
export const liveSource: unique symbol = Symbol.for("reactivly.source") as never;

/**
 * A live procedure of a client, not called: `useLive` and `createLiveStore` take it, with its
 * `input` in their options.
 */
export interface LiveTopic<I, T> {
  readonly [liveSource]: (input: I) => LiveClientSource<T>;
}

/** The source of a procedure with its input, or the one given. */
export const sourceFor = <S extends object>(from: LiveTopic<never, unknown> | S, input: unknown) =>
  (liveSource in from ? from[liveSource](input as never) : from) as Exclude<S, LiveTopic<never, unknown>>;

/** The input of a procedure, with `undefined` when it can do without. */
type InputOf<P> = P extends (...args: infer A) => unknown
  ? A extends [input: infer I, ...rest: unknown[]]
    ? I
    : A extends [input?: infer I, ...rest: unknown[]] ? I | undefined : never
  : never;

/**
 * The live procedures of a client of tRPC or oRPC, at the same place as on the client itself, for
 * `useLive` and `createLiveStore`. What is not `live()` is left out.
 */
export type LiveSources<A> = A extends (...args: never) => unknown
  ? A extends LiveProcedure
    ? [Sent<A>] extends [never]
      ? never
      : Sent<A> extends AnyLiveUpdate
        ? LiveTopic<InputOf<A>, LiveValue<Sent<A>>>
        : never
    : never
  : A extends object
    ? { readonly [K in keyof A & string as [LiveSources<A[K]>] extends [never] ? never : K]: LiveSources<A[K]> } extends infer Tree
      ? [keyof Tree] extends [never] ? never : Tree
      : never
    : never;

export interface LiveClient<C> {
  /**
   * Follows a live procedure until the returned function is called. `onState` gets whole states,
   * patches applied, and nothing when the content did not change. A subscription that fails gives
   * a `lost` state with the last value, then a `ready` one when it is back, even with the same value.
   * While it is interrupted, the value is `stale`.
   */
  follow<T>(
    start: (connection: C, on: LiveSubscriber<T>) => LiveSubscription<T>,
    onState: (state: LiveClientState<T>) => void
  ): () => void;
  /**
   * Every live procedure of `api`, for `useLive` (React) or `createLiveStore`, without declaring them
   * one by one. Named as on the client, and not called: `posts.subscribe` with tRPC, `posts` with
   * oRPC. Call `sources` once, next to the client, not in a component.
   *
   * ```tsx
   * export const live = feed.sources(({ api }) => api);
   *
   * const messages = useLive(live.messages.subscribe, { input: roomId }); // tRPC
   * const messages = useLive(live.messages, { input: roomId });           // oRPC
   * ```
   */
  sources<A>(api: (connection: C) => A): LiveSources<A>;
  /**
   * One procedure and its input, as `sources` does for all. `name` identifies the
   * procedure in this client: the same name and input are the same subscription.
   *
   * ```tsx
   * const messages = useLive(feed.source("messages", ({ api }) => api.messages.subscribe, roomId)); // tRPC
   * const messages = useLive(feed.source("messages", ({ api }) => api.messages, roomId)); // oRPC
   * ```
   */
  source<P extends LiveProcedure<undefined>>(name: string, procedure: (connection: C) => P): LiveClientSource<LiveValue<Sent<P>>>;
  source<P extends LiveProcedure, I>(
    name: string,
    procedure: (connection: C) => P & LiveProcedure<I>,
    input: I
  ): LiveClientSource<LiveValue<Sent<P>>>;
  /**
   * Starts everything again on a new connection, e.g. when the account changes. The values are
   * forgotten (`loading`), and late answers to the previous subscriptions are ignored.
   */
  restart(): void;
  /** Stops everything and closes the connection. A later `follow` opens a new one. */
  close(): void;
}

/** The last value of a state, if it has one, and whether it is stale. */
const valueOf = <T>(state: LiveClientState<T> | undefined): { value: T; stale?: true } | undefined =>
  state && state.status !== "loading" && "value" in state
    ? { value: state.value as T, ...(state.stale && { stale: true }) }
    : undefined;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Calls the application. What it throws is its bug, not the subscription's: reported as an uncaught error. */
function tell(callback: () => void) {
  try {
    callback();
  } catch (error) {
    setTimeout(() => {
      throw error;
    });
  }
}

/** A followed subscription, as the connection sees it. */
interface Follow {
  start(): void;
  halt(): void;
  /** Halts, and forgets the last value: the client restarts. */
  reset(): void;
  /** The connection is gone: what to call for the subscription on now, if it is still the same. */
  losing(): () => void;
}

/** One of those who follow the same source. */
interface Listener {
  onState(state: LiveClientState<never>): void;
  onRestart(): void;
  onLost(): void;
}

/** One subscription for all those who follow the same source. */
interface Shared {
  readonly key: readonly unknown[];
  readonly listeners: Set<Listener>;
  /** The last state given to them, and what the client's `restarts` was then. */
  state: LiveClientState<never> | undefined;
  restart: number;
  /** Cut before its first value. */
  lost: boolean;
  stop: (() => void) | undefined;
}

/** How a subscription ends: no longer wanted, by itself, or with its connection. */
type End = "stopped" | "over" | "lost";

let clients = 0;

/**
 * Follows live procedures over one shared connection, whatever the transport.
 *
 * ```ts
 * const feed = createLiveClient({
 *   connect: () => {
 *     const socket = createWSClient({ url });
 *     return { socket, api: createTRPCClient<AppRouter>({ links: [wsLink({ client: socket })] }) };
 *   },
 *   close: ({ socket }) => socket.close(),
 * });
 * const stop = feed.follow(({ api }, on) => api.posts.subscribe(undefined, on), (state: LiveState<Post[]>) => render(state));
 * ```
 */
export function createLiveClient<C>(options: LiveClientOptions<C>): LiveClient<C> {
  const { idle = 5000, retry = {} } = options;
  const { minDelay = 1000, maxDelay = 30_000 } = retry;
  const id = ++clients;
  let restarts = 0;
  const follows = new Set<Follow>();
  const shared = new Set<Shared>();
  let connection: { value: C } | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  // Not at once: the subscriptions stopped just before may still have to tell the server.
  const close = (value: C) =>
    void setTimeout(() => void (async () => options.close?.(value))().catch(() => {}));

  const disconnect = () => {
    clearTimeout(idleTimer);
    const old = connection;
    connection = undefined;
    if (old) close(old.value);
  };

  const connected = (): C => {
    clearTimeout(idleTimer);
    if (connection) return connection.value;
    let gone = false;
    let mine: { value: C } | undefined;
    const value = options.connect(() => {
      gone = true;
      if (!mine || connection !== mine) return;
      disconnect();
      // Each one as it is now: `onState` may stop or restart the next ones.
      for (const lose of [...follows].map((follow) => follow.losing())) lose();
    });
    if (gone) {
      close(value);
      throw new Error("The connection was lost");
    }
    connection = mine = { value };
    return value;
  };

  function follow<T>(
    start: (connection: C, on: LiveSubscriber<T>) => LiveSubscription<T>,
    onState: (state: LiveClientState<T>) => void,
    onRestart?: () => void,
    onLost?: () => void
  ) {
    /** Changes when a subscription ends: what the previous ones still send is ignored. */
    let turn = 0;
    /** Defined while a subscription is on. */
    let cancel: ((how: End) => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = minDelay;
    /** What `onState` got last. */
    let shown: LiveClientState<T> | undefined;
    /** What the current subscription sent since the last cut: the base of its next patch. */
    let received: LiveState<T> | undefined;
    /** It had sent a value before that cut. */
    let resumed = false;
    let startedAt = 0;

    const show = (next: LiveClientState<T>) => {
      const last = valueOf(shown);
      const value = valueOf(next);
      // Same content: the value keeps its reference, for UIs that compare it.
      if (last && value && same(last.value, value.value)) next = { ...next, value: last.value } as LiveClientState<T>;
      if (same(shown, next)) return;
      shown = next;
      tell(() => onState(next));
    };

    const halt = (how: End = "stopped") => {
      turn++;
      clearTimeout(timer);
      const stop = cancel;
      cancel = undefined;
      stop?.(how);
    };

    /** Until the next value, what is shown may be out of date. */
    const interrupted = () => {
      resumed ||= valueOf(received) !== undefined;
      received = undefined;
      if (shown && shown.status !== "loading" && "value" in shown) show({ ...shown, stale: true });
      else if (onLost) tell(onLost);
    };

    const ended = (error: unknown, failed: boolean, how: End = "over") => {
      const worked = resumed || valueOf(received) !== undefined;
      const mine = turn + 1;
      halt(how);
      if (mine !== turn) return; // stopped or restarted by what `halt` called
      const last = valueOf(shown);
      if (failed || !worked)
        show({ status: "lost", error: { message: messageOf(error) }, ...(last && { ...last, stale: true }) });
      else interrupted();
      if (mine !== turn) return; // or by `onState`
      if (failed && retry.when && !retry.when(error)) return;
      if (mine !== turn) return; // or by `when`
      // Not after a first value alone: a server failing right after it would be called in a loop.
      if (worked && Date.now() - startedAt > delay) delay = minDelay;
      timer = setTimeout(begin, delay * (0.75 + Math.random() * 0.5));
      delay = Math.min(maxDelay, delay * 2);
    };

    const receive = (update: LiveUpdate<T>) => {
      try {
        received = applyLiveUpdate(received, update);
      } catch (error) {
        return ended(error, true, "stopped"); // a patch that does not apply: start again from a whole value
      }
      if (received.status === "error") show("value" in received ? received : { ...valueOf(shown), ...received });
      // A subscription started again loads: what is shown stays until its first value.
      else if (received.status === "ready" || !shown) show(received);
    };

    const begin = () => {
      halt();
      const mine = turn;
      const ctrl = new AbortController();
      let subscription: LiveSubscription<T> | undefined;
      let over = false;
      cancel = (how) => {
        if (how === "stopped") ctrl.abort();
        // Most streams end with their connection, a moment later: the others are aborted. Nothing
        // is left to abort in one that is over, and oRPC would throw on its closed socket.
        if (how === "lost") setTimeout(() => !over && ctrl.abort());
        if (subscription && "unsubscribe" in subscription) subscription.unsubscribe();
      };
      received = undefined;
      resumed = false;
      startedAt = Date.now();
      const on: LiveSubscriber<T> = {
        signal: ctrl.signal,
        onData: (update) => void (mine === turn && receive(update)),
        onError: (error) => {
          over = true;
          if (mine === turn) ended(error, true);
        },
        onComplete: () => {
          over = true;
          if (mine === turn) ended(new Error("The subscription ended without a value"), false);
        },
        onConnectionStateChange: ({ state, error }) => {
          // Also `connecting` the first time, with no error and nothing shown.
          if (mine === turn && state === "connecting" && (error || valueOf(shown))) interrupted();
        },
      };
      try {
        subscription = start(connected(), on);
      } catch (error) {
        return on.onError(error);
      }
      if (!("unsubscribe" in subscription)) void drain(subscription, on);
      else if (mine !== turn) subscription.unsubscribe(); // ended before `start` returned
    };

    const entry: Follow = {
      start: begin,
      halt,
      reset() {
        halt();
        delay = minDelay;
        if (!onRestart) return void (shown && show({ status: "loading" }));
        shown = { status: "loading" };
        tell(onRestart);
      },
      losing() {
        // One waiting for its next attempt, or for `restart()`, loses nothing.
        if (!cancel) return () => {};
        const mine = turn;
        return () => void (mine === turn && ended(new Error("The connection was lost"), true, "lost"));
      },
    };
    follows.add(entry);
    begin();
    return () => {
      if (!follows.delete(entry)) return;
      halt();
      if (follows.size > 0) return;
      idleTimer = setTimeout(disconnect, idle);
      (idleTimer as { unref?: () => void }).unref?.(); // Node: an idle connection keeps nothing alive
    };
  }

  type Start = (input: unknown, on: LiveSubscriber<never>) => LiveSubscription<never>;
  type StartOn = (connection: C, on: LiveSubscriber<never>) => LiveSubscription<never>;

  // By content, not by a text of the key: two inputs that JSON writes alike (a `Map`) are not the same.
  const sharedOf = (key: readonly unknown[]) => [...shared].find((one) => same(one.key, key));
  /** Not one of before a restart that is under way: it belongs to another account. */
  const stateOf = (one: Shared | undefined) => (one?.restart === restarts ? one.state : undefined);

  /** Follows a source with those who already do, or first. */
  function join(key: readonly unknown[], start: StartOn, listener: Listener) {
    const found = sharedOf(key);
    const one: Shared = found ?? { key, listeners: new Set(), state: undefined, restart: restarts, lost: false, stop: undefined };
    one.listeners.add(listener);
    if (found) {
      const state = stateOf(found);
      if (state) tell(() => listener.onState(state));
      if (found.lost && found.listeners.has(listener)) tell(() => listener.onLost());
    } else {
      shared.add(one);
      const waiting: { change: Partial<Shared>; to: (listener: Listener) => void; restart: number }[] = [];
      let telling = false;
      // One at a time: a listener may cause the next one, which the others must not get first.
      const all = (change: Partial<Shared>, to: (listener: Listener) => void) => {
        waiting.push({ change, to, restart: restarts });
        if (telling) return;
        telling = true;
        for (let next = waiting.shift(); next; next = waiting.shift()) {
          const { change, to, restart } = next;
          // A listener may also restart or close the client: what is from before goes to nobody else.
          const valid = () => restart === restarts && shared.has(one);
          if (!valid()) continue;
          Object.assign(one, change);
          for (const each of [...one.listeners]) if (valid() && one.listeners.has(each)) tell(() => to(each));
        }
        telling = false;
      };
      const stop = follow<never>(
        start,
        (state) => all({ state, lost: false }, (each) => each.onState(state)),
        () => all({ state: undefined, lost: false, restart: restarts }, (each) => each.onRestart()),
        () => all({ lost: true }, (each) => each.onLost())
      );
      if (one.listeners.size > 0) one.stop = stop;
      else stop(); // they all left at the first state, given at once
    }
    return () => {
      if (!one.listeners.delete(listener) || one.listeners.size > 0) return;
      shared.delete(one);
      one.stop?.();
    };
  }

  const sourceOf = (name: unknown, start: StartOn, input: unknown) => {
    const queryKey = input === undefined ? [id, name] : [id, name, input]; // `null` is an input
    return {
      queryKey,
      follow: (onState: Listener["onState"], onRestart: () => void, onLost: () => void) => join(queryKey, start, { onState, onRestart, onLost }),
      current: () => stateOf(sharedOf(queryKey)),
      restarts: () => restarts,
    };
  };

  let trees = 0;
  /** Any path of the client, whatever its procedures: they are only known by their types. */
  const sources = (api: (connection: C) => unknown) => {
    const tree = ++trees; // two of them may have the same path for different procedures
    const at = (path: string[]): unknown =>
      new Proxy(
        {
          [liveSource]: (input: unknown) =>
            sourceOf(
              [tree, ...path],
              (connection, on) => {
                // Called on its parent, as the application would.
                const root = { "": api(connection) };
                const steps = ["", ...path];
                const last = steps.pop()!;
                const parent = steps.reduce<unknown>((value, key) => (value as Record<string, unknown>)[key], root);
                return (parent as Record<string, Start>)[last]!(input, on);
              },
              input
            ),
        } as Record<string | symbol, unknown>,
        {
          // Not a promise: it can be returned by an async function.
          get: (own, key) => (typeof key === "symbol" ? own[key] : key === "then" ? undefined : at([...path, key])),
        }
      );
    return at([]);
  };

  return {
    follow: (start, onState) => follow(start, onState),
    sources: sources as never, // its type is too deep to compare
    source: (name: string, procedure: (connection: C) => LiveProcedure, input?: unknown) =>
      sourceOf(name, (connection, on) => (procedure(connection) as unknown as Start)(input, on), input),
    restart() {
      restarts++;
      const all = [...follows];
      for (const follow of all) follow.halt();
      disconnect();
      for (const follow of all) if (follows.has(follow)) follow.reset();
      for (const follow of all) if (follows.has(follow)) follow.start();
    },
    close() {
      const all = [...follows];
      follows.clear();
      shared.clear();
      for (const follow of all) follow.halt();
      disconnect();
    },
  };
}

/** Reads a stream into `on`, until it ends or `on.signal` aborts. */
async function drain<T>(
  stream: AsyncIterable<LiveUpdate<T>> | PromiseLike<AsyncIterable<LiveUpdate<T>>>,
  on: LiveSubscriber<T>
) {
  try {
    const iterator = (await stream)[Symbol.asyncIterator]();
    const stop = () => void (async () => iterator.return?.())().catch(() => {});
    if (on.signal.aborted) return stop();
    on.signal.addEventListener("abort", stop, { once: true });
    for (;;) {
      const next = await iterator.next();
      if (next.done) return on.onComplete();
      if (on.signal.aborted) return; // `return` is optional: an iterator without it would go on
      on.onData(next.value);
    }
  } catch (error) {
    on.onError(error);
  }
}
