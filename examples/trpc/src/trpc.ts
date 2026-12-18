import { QueryClient } from "@tanstack/react-query";
import {
  createTRPCClient,
  createWSClient,
  httpBatchLink,
  httpSubscriptionLink,
  splitLink,
  wsLink,
} from "@trpc/client";
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query";
import type { AppRouter } from "../server/router.ts";

export const queryClient = new QueryClient();

/** `?transport=sse` or `?transport=ws` (default). Same router, same session cookie. */
export const transport = new URLSearchParams(location.search).get("transport") === "sse" ? "sse" : "ws";

const links =
  transport === "ws"
    ? [wsLink({ client: createWSClient({ url: `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/trpc` }) })]
    : [
        // Subscriptions over SSE, everything else over batched HTTP.
        splitLink({
          condition: (op) => op.type === "subscription",
          true: httpSubscriptionLink({ url: "/trpc" }),
          false: httpBatchLink({ url: "/trpc" }),
        }),
      ];

const client = createTRPCClient<AppRouter>({ links });

export const trpc = createTRPCOptionsProxy<AppRouter>({ client, queryClient });
