// Internal: notices a database connection that died without a word, for the database sub-paths.
// Only uses timers: no Node built-ins.

export interface HeartbeatOptions {
  /** Time between two checks, in ms. Defaults to 30 000. */
  interval?: number;
  /** Longest wait for an answer, also to open the connection, in ms. Defaults to 10 000. */
  timeout?: number;
}

/** The delays to use, or `undefined` when the heartbeat is off. */
export const heartbeatDelays = (option: HeartbeatOptions | false | undefined) => {
  if (option === false) return undefined;
  const { interval = 30_000, timeout = 10_000 } = option ?? {};
  return { interval, timeout };
};

/** The other side did not answer in time. */
export class NoAnswer extends Error {}

/** `answer`, or a rejection with {@link NoAnswer} after `timeout` ms (never without a timeout). */
export function inTime<T>(answer: Promise<T>, timeout: number | undefined, message: string): Promise<T> {
  if (timeout === undefined) return answer;
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // One more turn: after a blocked event loop, the answer may be there, not read yet.
      timer = setTimeout(() => reject(new NoAnswer(message)), 0);
    }, timeout);
  });
  return Promise.race([answer, late]).finally(() => clearTimeout(timer));
}
