import { liveStream as stream, type LiveStreamOptions } from "../../src/index.js";

const formatError = (error: unknown) => ({ message: error instanceof Error ? error.message : String(error) });

/** `liveStream` that gives the real message of errors, which a client does not get by default. */
export const liveStream = ((fn: () => unknown, options?: LiveStreamOptions) =>
  stream(fn, { formatError, ...options })) as typeof stream;
