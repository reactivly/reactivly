import type { LiveClientState } from "@reactivly/core/client";
import type { ReactNode } from "react";

/** Renders a live state: loading, value (dimmed while refreshing), error of the procedure or lost connection. */
export function Live<T>(props: { state: LiveClientState<T>; children: (value: T) => ReactNode }) {
  const { state } = props;
  if (state.status === "loading") return <em>loading…</em>;
  if (state.error)
    return (
      <span>
        <strong style={{ color: "crimson" }}>{state.error.message}</strong>
        {state.value !== undefined && <> — {props.children(state.value)}</>}
      </span>
    );
  return <span style={{ opacity: state.refreshing ? 0.5 : 1 }}>{props.children(state.value)}</span>;
}
