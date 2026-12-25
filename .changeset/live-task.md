---
"@reactivly/core": minor
---

`createLiveTask(source, action, { retry, onError })` runs an async action on the server at each change of a reactive read,
e.g. to empty an outbox at each `NOTIFY`. One run at a time, the changes meanwhile make one more, and nothing is lost
while the source is down. `stop()` waits for the current run. `liveStats()` counts them apart: `tasks`, `taskRuns`,
`taskErrors`, `taskRetries`.
