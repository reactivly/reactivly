import { sessionCookieOnUpgrade } from "@examples/shared";
import { createHTTPServer } from "@trpc/server/adapters/standalone";
import { applyWSSHandler } from "@trpc/server/adapters/ws";
import { WebSocketServer } from "ws";
import { appRouter, createContext } from "./router.js";

// One port, both transports: HTTP (queries, mutations, SSE subscriptions) and WebSocket.
// The client reaches it through Vite's proxy (/trpc), so the session cookie is same-origin.
const server = createHTTPServer({ router: appRouter, createContext });
const wss = new WebSocketServer({ server });
sessionCookieOnUpgrade(wss);
const ws = applyWSSHandler({ wss, router: appRouter, createContext });

server.listen(2022);
console.log("tRPC on http://localhost:2022 (HTTP + SSE) and ws://localhost:2022, proxied at http://localhost:3000/trpc");

const shutdown = () => {
  ws.broadcastReconnectNotification();
  wss.close();
  server.close();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
