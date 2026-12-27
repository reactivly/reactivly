import { createORPCClient } from "@orpc/client";
import { RPCLink as FetchLink } from "@orpc/client/fetch";
import { RPCLink as WebSocketLink } from "@orpc/client/websocket";
import type { RouterClient } from "@orpc/server";
import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import { createLiveClient } from "@reactivly/core/client";
import { QueryClient } from "@tanstack/react-query";
import type { AppRouter } from "../server/router.ts";

export const queryClient = new QueryClient();

/** `?transport=sse` or `?transport=ws` (default). Same router, same session cookie. */
export const transport = new URLSearchParams(location.search).get("transport") === "sse" ? "sse" : "ws";

type Client = RouterClient<AppRouter>;
const http: Client = createORPCClient(new FetchLink({ url: `${location.origin}/rpc` })); // streams over SSE

/** The mutations, over HTTP with both transports. */
export const orpc = createTanstackQueryUtils(http);

const overSse = () => createLiveClient({ connect: () => http }).sources((api) => api);
/** A `WebSocket` does not reconnect by itself: `lost` asks for a new one. */
const overWs = () =>
  createLiveClient({
    connect: (lost) => {
      const socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/rpc`);
      socket.addEventListener("close", lost);
      const api: Client = createORPCClient(new WebSocketLink({ websocket: socket }));
      return { socket, api };
    },
    close: ({ socket }) => socket.close(),
  }).sources(({ api }) => api);

/** The live procedures, for `useLive`. */
export const live = transport === "ws" ? overWs() : overSse();
