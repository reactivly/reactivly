import { applyLiveUpdate, type LiveState } from "@reactivly/core/client";
import { experimental_streamedQuery, useMutation, useQuery } from "@tanstack/react-query";
import { useRef } from "react";
import { Live } from "./Live.tsx";
import { client, orpc, transport } from "./orpc.ts";

// experimental_liveOptions: the query's data is always the latest value yielded by the server.
const keepLive = <T,>(options: T) => ({ ...options, staleTime: Infinity, retry: false });

export function App() {
  return (
    <main style={{ fontFamily: "system-ui", maxWidth: 640, margin: "2rem auto", lineHeight: 1.6 }}>
      <h1>Reactivly × oRPC</h1>
      <p>
        Transport: <b>{transport === "ws" ? "WebSocket" : "SSE"}</b> ·{" "}
        <a href={transport === "ws" ? "?transport=sse" : "?transport=ws"}>
          switch to {transport === "ws" ? "SSE" : "WebSocket"}
        </a>
      </p>
      <p>
        Global state is shared by every client. Session state follows a cookie: it survives a reload and a change
        of transport; open a private window for another session.
      </p>
      <Counter />
      <File />
      <User />
      <Posts />
    </main>
  );
}

function Counter() {
  const counter = useQuery(keepLive(orpc.counter.experimental_liveOptions()));
  const increment = useMutation(orpc.increment.mutationOptions());
  return (
    <section>
      <h2>Global counter</h2>
      <Live state={counter.data}>{(n) => <b>{n}</b>}</Live>{" "}
      <button onClick={() => increment.mutate({ by: 1 })}>+1</button>
    </section>
  );
}

function File() {
  const file = useQuery(keepLive(orpc.file.experimental_liveOptions()));
  return (
    <section>
      <h2>examples/shared/data.txt</h2>
      <Live state={file.data}>{(text) => <code>{text}</code>}</Live>
    </section>
  );
}

function User() {
  const user = useQuery(keepLive(orpc.user.experimental_liveOptions()));
  const login = useMutation(orpc.login.mutationOptions());
  const logout = useMutation(orpc.logout.mutationOptions());
  const name = useRef<HTMLInputElement>(null);
  return (
    <section>
      <h2>Session user</h2>
      <Live state={user.data}>
        {(u) =>
          u ? (
            <>
              Hello, {u}! <button onClick={() => logout.mutate({})}>Logout</button>
            </>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                login.mutate({ name: name.current?.value ?? "" });
              }}
            >
              <input ref={name} placeholder="name" /> <button>Login</button>
              {login.error && <small style={{ color: "crimson" }}> {login.error.message}</small>}
            </form>
          )
        }
      </Live>
    </section>
  );
}

type Post = { id: number; name: string };

function Posts() {
  // Sent as patches: a streamed query reduces every update, in order, with applyLiveUpdate.
  const posts = useQuery(
    keepLive({
      queryKey: orpc.posts.experimental_liveKey(),
      queryFn: experimental_streamedQuery({
        streamFn: ({ signal }) => client.posts(undefined, { signal }),
        reducer: applyLiveUpdate,
        initialValue: { status: "loading" } as LiveState<Post[]>,
      }),
    })
  );
  const count = useQuery(keepLive(orpc.itemCount.experimental_liveOptions()));
  const setMinLength = useMutation(orpc.setMinLength.mutationOptions());
  const addPost = useMutation(orpc.addPost.mutationOptions());
  const deletePost = useMutation(orpc.deletePost.mutationOptions());
  const text = useRef<HTMLInputElement>(null);
  return (
    <section>
      <h2>
        Posts (Postgres) — <Live state={count.data}>{(n) => <>{n} in total</>}</Live>
      </h2>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!text.current?.value) return;
          addPost.mutate({ name: text.current.value });
          text.current.value = "";
        }}
      >
        <input ref={text} placeholder="new post" /> <button>Add</button>
      </form>
      <label>
        Min length (per session):{" "}
        <input
          type="number"
          min={0}
          max={20}
          defaultValue={0}
          onChange={(e) => setMinLength.mutate({ value: Number(e.target.value) })}
        />
      </label>
      <Live state={posts.data}>
        {(list) => (
          <ul>
            {list.map((post) => (
              <li key={post.id}>
                #{post.id} {post.name}{" "}
                <button onClick={() => deletePost.mutate({ id: post.id })}>×</button>
              </li>
            ))}
          </ul>
        )}
      </Live>
    </section>
  );
}
