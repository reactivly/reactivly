---
"@reactivly/core": minor
---

**Breaking:** `@reactivly/core/pg` reads a dot in the name of a table as its schema: `"chat.messages"`, as Kysely writes it, is the table `messages` of `chat`, on the same channel as the Drizzle table of `pgSchema("chat")`. A table whose own name holds a dot can no longer be given as a string.
