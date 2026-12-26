// `@reactivly/core/client`: the client side of `live()`, for any runtime (browser, Node, Deno…)
// and any transport. No dependency; only types come from the core.
export type {
  LiveError,
  LiveKey,
  LiveListPatch,
  LiveObjectPatch,
  LivePatch,
  LiveState,
  LiveUpdate,
} from "../core/protocol.js";
export { applyLiveUpdate, applyPatch, liveStates } from "./apply.js";
export { createLiveClient } from "./live-client.js";
export { liveOptions } from "./orpc.js";
export type { LiveOrpcProcedure } from "./orpc.js";
export { createLiveStore } from "./store.js";
export type { LiveSource, LiveStore, LiveStoreOptions } from "./store.js";
export type {
  AnyLiveUpdate,
  LiveClient,
  LiveClientOptions,
  LiveClientRetry,
  LiveClientSource,
  LiveClientState,
  LiveProcedure,
  LiveSources,
  LiveSubscriber,
  LiveSubscription,
  LiveValue,
} from "./live-client.js";
