import { applyWSSHandler } from "@trpc/server/adapters/ws";
import { WebSocketServer } from "ws";
import { appRouter, createContext } from "./router.js";

const wss = new WebSocketServer({ port: 2022 });
const handler = applyWSSHandler({ wss, router: appRouter, createContext });

console.log("tRPC WebSocket server on ws://localhost:2022");

const shutdown = () => {
  handler.broadcastReconnectNotification();
  wss.close();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
