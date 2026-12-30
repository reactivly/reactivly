import { watch, type FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import { createMemo, from, type Accessor } from "@solidjs/signals";
import { devtools } from "../shared/devtools.js";
import { createRetry, type ReconnectOptions } from "../shared/retry.js";

export type { ReconnectOptions };

export interface WatchFileOptions {
  /** Defaults to `"utf8"`. */
  encoding?: BufferEncoding;
  /** Groups bursts of change events (editors often write several times). Defaults to 20 ms. */
  debounce?: number;
  /**
   * When the file cannot be read or watched (missing, replaced, permissions), readers get the
   * error with their last content, and the file is read and watched again while someone reads.
   * Delays between attempts: 250 ms, doubling up to 10 s by default. `false` keeps the error.
   */
  reconnect?: ReconnectOptions | false;
}

/** The content, or the error of a file that cannot be read right now. */
type State = { content: string } | { error: unknown };

/**
 * The content of a file, as a lazy Solid accessor: the file is watched while
 * something reads it, and the watcher is closed after the last reader leaves.
 *
 * ```ts
 * const config = watchFile("./config.json");
 * const parsed = createMemo(() => JSON.parse(config()));
 * ```
 */
export function watchFile(path: string, options: WatchFileOptions = {}): Accessor<string> {
  const { encoding = "utf8", debounce = 20, reconnect } = options;

  // An error is a state, not the end of the stream (`from` stops after an error): the content
  // comes back when the file does.
  const source = createMemo(
    () =>
      from<State>((next) => {
        let watcher: FSWatcher | undefined;
        let timer: NodeJS.Timeout | undefined;
        let latestRead = 0;
        let closed = false;
        let loaded = false;

        const failed = (err: unknown) => {
          if (closed) return;
          // Reads and change events from before the failure must not clear it.
          latestRead++;
          clearTimeout(timer);
          devtools()?.changed(content, "failed");
          next({ error: err });
          watcher?.close();
          watcher = undefined;
          if (reconnect !== false) retry.schedule();
        };

        /** Reads the file; only the latest read publishes. Rejects if that read fails. */
        const load = async () => {
          const id = ++latestRead;
          try {
            const text = await readFile(path, { encoding });
            if (closed || id !== latestRead) return;
            devtools()?.changed(content, loaded ? undefined : "loaded");
            loaded = true;
            next({ content: text });
          } catch (err) {
            if (!closed && id === latestRead) throw err;
          }
        };

        const arm = () => {
          watcher?.close();
          const w = watch(path, (event) => {
            clearTimeout(timer);
            timer = setTimeout(() => {
              try {
                // Editors that save by replacing the file end the watch: watch the new file.
                if (event === "rename") arm();
              } catch (err) {
                return failed(err);
              }
              load().catch(failed);
            }, debounce);
          });
          w.on("error", (err) => {
            if (watcher === w) failed(err);
          });
          watcher = w;
        };

        const retry = createRetry(async () => {
          if (closed) return;
          arm();
          await load();
        }, reconnect || {});

        try {
          arm();
        } catch (err) {
          failed(err);
        }
        if (watcher) load().catch(failed);

        return () => {
          closed = true;
          retry.cancel();
          clearTimeout(timer);
          watcher?.close();
        };
      }),
    { lazy: true }
  );

  const content = createMemo(
    () => {
      const state = source();
      if ("error" in state) throw state.error;
      return state.content;
    },
    { lazy: true }
  );
  return () => {
    devtools()?.read(content, path);
    return content();
  };
}
