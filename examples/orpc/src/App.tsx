import { useLive } from "@reactivly/core/react";
import { useMutation } from "@tanstack/react-query";
import { useRef } from "react";
import { Live } from "./Live.tsx";
import { liveOptions, orpc, transport } from "./orpc.ts";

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
  const counter = useLive(liveOptions(orpc.counter));
  const increment = useMutation(orpc.increment.mutationOptions());
  return (
    <section>
      <h2>Global counter</h2>
      <Live state={counter}>{(n) => <b>{n}</b>}</Live>{" "}
      <button onClick={() => increment.mutate({ by: 1 })}>+1</button>
    </section>
  );
}

function File() {
  const file = useLive(liveOptions(orpc.file));
  return (
    <section>
      <h2>examples/shared/data.txt</h2>
      <Live state={file}>{(text) => <code>{text}</code>}</Live>
    </section>
  );
}

function User() {
  const user = useLive(liveOptions(orpc.user));
  const login = useMutation(orpc.login.mutationOptions());
  const logout = useMutation(orpc.logout.mutationOptions());
  const name = useRef<HTMLInputElement>(null);
  return (
    <section>
      <h2>Session user</h2>
      <Live state={user}>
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

function Posts() {
  // Sent as patches: useLive applies them, nothing changes here.
  const posts = useLive(liveOptions(orpc.posts));
  const count = useLive(liveOptions(orpc.itemCount));
  const setMinLength = useMutation(orpc.setMinLength.mutationOptions());
  const addPost = useMutation(orpc.addPost.mutationOptions());
  const deletePost = useMutation(orpc.deletePost.mutationOptions());
  const text = useRef<HTMLInputElement>(null);
  return (
    <section>
      <h2>
        Posts (Postgres) — <Live state={count}>{(n) => <>{n} in total</>}</Live>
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
      <Live state={posts}>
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
