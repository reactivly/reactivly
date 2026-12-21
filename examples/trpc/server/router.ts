import { initTRPC } from "@trpc/server";
import type { CreateHTTPContextOptions } from "@trpc/server/adapters/standalone";
import type { CreateWSSContextFnOptions } from "@trpc/server/adapters/ws";
import {
  addItem,
  counter,
  deleteItem,
  fileContent,
  itemCount,
  sessionId,
  sessions,
  untilClose,
  setCounter,
} from "@examples/shared";
import { live } from "@reactivly/core";
import { z } from "zod";

/**
 * One session per cookie, for both transports. Over WebSocket, createContext runs once per
 * connection: the session is held until the socket closes, and found again after a reconnection.
 * Over HTTP/SSE it runs per request: held for the request (the whole stream, for a subscription).
 */
export function createContext({ req, res }: CreateHTTPContextOptions | CreateWSSContextFnOptions) {
  const id = sessionId(req, (cookie) => "setHeader" in res && res.setHeader("Set-Cookie", cookie));
  return { session: sessions.hold(id, untilClose(res)) };
}

const t = initTRPC.context<typeof createContext>().create();

export const appRouter = t.router({
  // Global state
  counter: t.procedure.subscription(async function* ({ signal }) {
    yield* live(counter, { signal });
  }),
  increment: t.procedure
    .input(z.object({ by: z.number().int() }))
    .mutation(({ input }) => void setCounter((n) => n + input.by)),

  // External sources
  file: t.procedure.subscription(async function* ({ signal }) {
    yield* live(fileContent, { signal });
  }),
  itemCount: t.procedure.subscription(async function* ({ signal }) {
    yield* live(itemCount, { signal });
  }),

  // Session state
  user: t.procedure.subscription(async function* ({ ctx, signal }) {
    yield* live(ctx.session.user, { signal });
  }),
  login: t.procedure
    .input(z.object({ name: z.string().min(2).max(20) }))
    .mutation(({ ctx, input }) => void ctx.session.setUser(input.name)),
  logout: t.procedure.mutation(({ ctx }) => void ctx.session.setUser(null)),

  // Session state × database. With `key`, the list is sent whole once, then as patches.
  posts: t.procedure.subscription(async function* ({ ctx, signal }) {
    yield* live(ctx.session.posts, { signal, key: "id" });
  }),
  setMinLength: t.procedure
    .input(z.object({ value: z.number().int().min(0).max(20) }))
    .mutation(({ ctx, input }) => void ctx.session.setMinLength(input.value)),
  addPost: t.procedure
    .input(z.object({ name: z.string().min(1) }))
    .mutation(async ({ input }) => void (await addItem(input.name))),
  deletePost: t.procedure
    .input(z.object({ id: z.number().int() }))
    .mutation(async ({ input }) => void (await deleteItem(input.id))),
});

export type AppRouter = typeof appRouter;
