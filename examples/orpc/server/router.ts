import { os } from "@orpc/server";
import {
  addItem,
  counter,
  deleteItem,
  fileContent,
  itemCount,
  setCounter,
  type Session,
} from "@examples/shared";
import { live } from "@reactivly/core";
import { z } from "zod";

/** The client's session (found by cookie), put in the context by server/index.ts for both transports. */
const base = os.$context<{ session: Session }>();

export const router = {
  // Global state
  counter: base.handler(async function* ({ signal }) {
    yield* live(counter, { signal });
  }),
  increment: base
    .input(z.object({ by: z.number().int() }))
    .handler(({ input }) => void setCounter((n) => n + input.by)),

  // External sources
  file: base.handler(async function* ({ signal }) {
    yield* live(fileContent, { signal });
  }),
  itemCount: base.handler(async function* ({ signal }) {
    yield* live(itemCount, { signal });
  }),

  // Session state
  user: base.handler(async function* ({ context, signal }) {
    yield* live(context.session.user, { signal });
  }),
  login: base
    .input(z.object({ name: z.string().min(2).max(20) }))
    .handler(({ context, input }) => void context.session.setUser(input.name)),
  logout: base.handler(({ context }) => void context.session.setUser(null)),

  // Session state × database. With `key`, the list is sent whole once, then as patches.
  posts: base.handler(async function* ({ context, signal }) {
    yield* live(context.session.posts, { signal, key: "id" });
  }),
  setMinLength: base
    .input(z.object({ value: z.number().int().min(0).max(20) }))
    .handler(({ context, input }) => void context.session.setMinLength(input.value)),
  addPost: base
    .input(z.object({ name: z.string().min(1) }))
    .handler(async ({ input }) => void (await addItem(input.name))),
  deletePost: base
    .input(z.object({ id: z.number().int() }))
    .handler(async ({ input }) => void (await deleteItem(input.id))),
};

export type AppRouter = typeof router;
