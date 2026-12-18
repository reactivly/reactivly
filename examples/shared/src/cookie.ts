import { randomUUID } from "node:crypto";
import type { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { WebSocketServer } from "ws";

const COOKIE = "reactivly_sid";
const assigned = new WeakMap<IncomingMessage, string>();

/**
 * The session id of a request: read from the cookie, or created, in which case `setCookie`
 * is called with the Set-Cookie value to send back. Stable for a given request.
 */
export function sessionId(req: IncomingMessage, setCookie: (value: string) => void): string {
  let id = assigned.get(req);
  if (id) return id;
  id = req.headers.cookie
    ?.split(";")
    .map((part) => part.trim().split("="))
    .find(([key]) => key === COOKIE)?.[1];
  if (!id) {
    id = randomUUID();
    setCookie(`${COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax`);
  }
  assigned.set(req, id);
  return id;
}

/** WebSocket: set the session cookie on the upgrade response, before the connection's context reads it. */
export function sessionCookieOnUpgrade(wss: WebSocketServer) {
  wss.on("headers", (headers, req) => void sessionId(req, (value) => headers.push(`Set-Cookie: ${value}`)));
}

/** An AbortSignal that aborts when the HTTP response or the WebSocket closes. */
export function untilClose(target: EventEmitter): AbortSignal {
  const controller = new AbortController();
  target.once("close", () => controller.abort());
  return controller.signal;
}
