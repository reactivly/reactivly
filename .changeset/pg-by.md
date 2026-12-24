---
"@reactivly/core": minor
---

PostgreSQL notifications per value of a column: `notifyTriggerSql(messages, { by: messages.ownerId })` creates the triggers, and `listener.table(messages, { by: messages.ownerId, value: user })` changes only when a row of that user does. An update of the column notifies the old and the new value, `TRUNCATE` every value, and a bulk write once per distinct value.
