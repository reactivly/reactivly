---
"@reactivly/core": patch
---

SQLite: a first read that fails after its readers left no longer counts as a failure for the next ones, which ran their queries once more for nothing.
