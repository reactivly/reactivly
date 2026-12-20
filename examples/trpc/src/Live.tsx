import type { LiveState } from "@reactivly/core";
import type { ReactNode } from "react";

/** Renders a LiveState: loading, value (dimmed while refreshing) or error. */
export function Live<T>(props: { state: LiveState<T> | undefined; children: (value: T) => ReactNode }) {
  const { state } = props;
  if (!state || state.status === "loading") return <em>loading…</em>;
  if (state.status === "error")
    return (
      <span>
        <strong style={{ color: "crimson" }}>{state.error.message}</strong>
        {"value" in state && state.value !== undefined && <> — {props.children(state.value)}</>}
      </span>
    );
  return <span style={{ opacity: state.refreshing ? 0.5 : 1 }}>{props.children(state.value)}</span>;
}
