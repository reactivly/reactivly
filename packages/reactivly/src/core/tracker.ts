// Internal: following what an async function reads, with Solid's reactions.
import { createReaction, createRoot, getOwner, NotReadyError, runWithOwner } from "@solidjs/signals";

export interface TrackerOptions {
  /** What the last call read changed. */
  changed: () => void;
  /** What the last call read now throws: its source is down. */
  failed: (thrown: unknown) => void;
  /** Whether the last call is not over: what it reads must then stay observed until the next one. */
  running: () => boolean;
}

export interface Tracker {
  /** Calls `fn` and tracks its reads (until its first `await`), in place of those of the last call. */
  call<T>(fn: () => T | Promise<T>): Promise<T>;
  /**
   * After a call whose reads had no value yet (a file being read, an async memo, another live query):
   * calls `ready` when they have one, or at the first change of the rest. `fn` is called again, for its
   * reads alone.
   */
  wait(notReady: NotReadyError, fn: () => unknown, ready: () => void): void;
}

const keepDependencies = new Error("A live query changed while it was running");

/** To create in the root that owns it: released with it. */
export function createTracker({ changed, failed, running }: TrackerOptions): Tracker {
  const owner = getOwner();
  let release: (() => void) | undefined;

  // Fires once at the first change of what the last call read (changes during that call do not fire
  // it: see `call`). One reaction per call, and the previous one is released after: a source that
  // both calls read stays observed.
  const track = (reads: () => void) => {
    const previous = release;
    runWithOwner(owner, () =>
      createRoot((dispose) => {
        release = dispose;
        createReaction({
          effect: changed,
          error: (thrown) => {
            if (thrown !== keepDependencies) failed(thrown);
          },
        })(reads);
      })
    );
    previous?.();
  };

  return {
    call<T>(fn: () => T | Promise<T>) {
      let result: Promise<T> | undefined;
      // Solid re-runs this once when a read changes, before the reaction: only the first pass
      // calls `fn`.
      let first = true;
      track(() => {
        if (first) {
          first = false;
          try {
            result = Promise.resolve(fn());
          } catch (error) {
            result = Promise.reject(error);
          }
          return;
        }
        if (!running()) return;
        // A pass that throws keeps its dependencies, one that returns releases them: what `fn`
        // reads stays observed until the next call, which would otherwise stop and start the
        // source again (and re-run for that, in a loop).
        changed();
        throw keepDependencies;
      });
      return result!;
    },
    wait(notReady, fn, ready) {
      let waiting = true;
      const wake = () => {
        if (!waiting) return;
        waiting = false;
        ready();
      };
      let first = true;
      track(() => {
        if (!first) {
          wake();
          throw keepDependencies; // observed until the next call reads it: it would start over
        }
        first = false;
        // What an async function threw is only known once its reads are over: read again, for
        // Solid to suspend this pass on them.
        void (async () => fn())().then(wake, (error) => error instanceof NotReadyError || wake());
        throw notReady;
      });
    },
  };
}
