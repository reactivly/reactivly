---
"@reactivly/core": minor
---

Add the ESLint rule `reactivly/no-read-after-await`, a warning in `recommended`: a signal, a table or a live query read after an `await` in a live query or an async memo is not tracked, and its changes were missed without an error.
