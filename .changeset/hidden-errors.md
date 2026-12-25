---
"@reactivly/core": minor
---

**Breaking:** `live()` no longer sends the message of an error to the clients by default: it could hold SQL, a host name or a path. They get `"Internal error"`, and the error goes to the console of the server, once for all the subscribers. To choose what they see, give `formatError`:

```ts
// the former behavior: only if no message holds a secret
live(fn, { formatError: (error) => ({ message: error instanceof Error ? error.message : String(error) }) });
```
