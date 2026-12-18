import { RPCHandler } from "@orpc/server/ws";
import { createSession } from "@examples/shared";
import { WebSocketServer } from "ws";
import { router } from "./router.js";

const handler = new RPCHandler(router);
const wss = new WebSocketServer({ port: 2023 });

// oRPC's context is computed per call: create the session per connection and close over it.
wss.on("connection", (ws) => {
  const session = createSession();
  ws.once("close", session.dispose);
  void handler.upgrade(ws, { context: { session } });
});

console.log("oRPC WebSocket server on ws://localhost:2023");

const shutdown = () => wss.close();
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
