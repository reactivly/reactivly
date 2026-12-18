import { initTRPC } from "@trpc/server";
import type { CreateWSSContextFnOptions } from "@trpc/server/adapters/ws";
import {
  addItem,
  counter,
  createSession,
  deleteItem,
  fileContent,
  itemCount,
  setCounter,
} from "@examples/shared";
import { live } from "reactivly";
import { z } from "zod";

/** Called once per WebSocket connection: one Solid root per client. */
export function createContext({ res }: CreateWSSContextFnOptions) {
  const session = createSession();
  res.once("close", session.dispose);
  return { session };
}

const t = initTRPC.context<typeof createContext>().create();

export const appRouter = t.router({
  // Global state
  counter: t.procedure.subscription(async function* ({ signal }) {
    yield* live(counter, { signal });
  }),
  increment: t.procedure
    .input(z.object({ by: z.number().int() }))
    .mutation(({ input }) => setCounter((n) => n + input.by)),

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

  // Session state × database
  posts: t.procedure.subscription(async function* ({ ctx, signal }) {
    yield* live(() => ctx.session.posts, { signal });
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
