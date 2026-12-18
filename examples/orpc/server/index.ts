import { sessionCookieOnUpgrade, sessionId, sessions, untilClose } from "@examples/shared";
import { RPCHandler as HttpHandler } from "@orpc/server/node";
import { RPCHandler as WsHandler } from "@orpc/server/ws";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { router } from "./router.js";

// One port, both transports, same router. The session is found by cookie (reactivly_sid):
// it survives reconnections and is shared by every request of a client.
// The client reaches the server through Vite's proxy (/rpc), so the cookie is same-origin.

// HTTP: one request per call, event-iterator results streamed as SSE. The session is held per request.
const http = new HttpHandler(router);
const server = createServer(async (req, res) => {
  const id = sessionId(req, (cookie) => res.setHeader("Set-Cookie", cookie));
  const context = { session: sessions.hold(id, untilClose(res)) };
  const { matched } = await http.handle(req, res, { prefix: "/rpc", context });
  if (!matched) res.writeHead(404).end();
});

// WebSocket: oRPC computes the context per call, so the session is held for the connection and closed over.
const ws = new WsHandler(router);
const wss = new WebSocketServer({ server });
sessionCookieOnUpgrade(wss);
wss.on("connection", (socket, req) => {
  const session = sessions.hold(sessionId(req, () => {}), untilClose(socket));
  void ws.upgrade(socket, { context: { session } });
});

server.listen(2023);
console.log("oRPC on http://localhost:2023/rpc (HTTP + SSE) and ws://localhost:2023, proxied at http://localhost:3001/rpc");

const shutdown = () => {
  wss.close();
  server.close();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
