import { watch, type FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import { createMemo, from, type Accessor } from "@solidjs/signals";

export interface WatchFileOptions {
  /** Defaults to `"utf8"`. */
  encoding?: BufferEncoding;
  /** Groups bursts of change events (editors often write several times). Defaults to 20 ms. */
  debounce?: number;
}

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
  const { encoding = "utf8", debounce = 20 } = options;

  return createMemo(
    () =>
      from<string>((next, error) => {
        let watcher: FSWatcher | undefined;
        let timer: NodeJS.Timeout | undefined;
        let latestRead = 0;
        let closed = false;

        const load = () => {
          const id = ++latestRead;
          readFile(path, { encoding }).then(
            (content) => {
              if (!closed && id === latestRead) next(content);
            },
            (err: unknown) => {
              if (!closed && id === latestRead) error(err);
            }
          );
        };

        const arm = () => {
          watcher?.close();
          watcher = watch(path, (event) => {
            clearTimeout(timer);
            timer = setTimeout(() => {
              // Editors that save by replacing the file end the watch: watch the new file.
              if (event === "rename") arm();
              load();
            }, debounce);
          });
          watcher.on("error", error);
        };

        try {
          arm();
        } catch (err) {
          error(err);
          return;
        }
        load();

        return () => {
          closed = true;
          clearTimeout(timer);
          watcher?.close();
        };
      }),
    { lazy: true }
  );
}
