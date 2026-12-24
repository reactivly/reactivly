import { createORPCClient } from "@orpc/client";
import { RPCLink as FetchLink } from "@orpc/client/fetch";
import { RPCLink as WebSocketLink } from "@orpc/client/websocket";
import type { RouterClient } from "@orpc/server";
import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import { QueryClient } from "@tanstack/react-query";
import type { AppRouter } from "../server/router.ts";

export const queryClient = new QueryClient();

/** `?transport=sse` or `?transport=ws` (default). Same router, same session cookie. */
export const transport = new URLSearchParams(location.search).get("transport") === "sse" ? "sse" : "ws";

const link =
  transport === "ws"
    ? new WebSocketLink({ websocket: new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/rpc`) })
    : new FetchLink({ url: `${location.origin}/rpc` }); // streams over SSE
const client: RouterClient<AppRouter> = createORPCClient(link);

export const orpc = createTanstackQueryUtils(client);

/** What useLive needs to follow a procedure without input. */
export const liveOptions = <U,>(procedure: {
  experimental_liveKey(): readonly unknown[];
  call(input: undefined, options: { signal: AbortSignal }): Promise<AsyncIterable<U>>;
}) => ({
  queryKey: procedure.experimental_liveKey(),
  subscribe: ({ signal }: { signal: AbortSignal }) => procedure.call(undefined, { signal }),
});
