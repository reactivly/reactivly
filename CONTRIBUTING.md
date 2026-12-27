# Contributing

The repository uses pnpm 12 (pinned in `packageManager`; Corepack or any recent pnpm picks it up).

```bash
pnpm install
pnpm lint
pnpm typecheck       # builds reactivly, then typechecks every package
pnpm test            # every test: real sockets, SQLite files, embedded Postgres and MySQL (downloaded once)
pnpm --filter @reactivly/bench load   # load test, see bench/README.md
pnpm check:package   # published shape: import graph, publint, attw, install without optional peers
```

## Releasing

Releases are automated with [Changesets](https://github.com/changesets/changesets):

1. With a change worth releasing, run `pnpm changeset`: pick the bump (patch, minor, major) and describe the change. Commit the file it creates. A breaking change is a minor for now: start it with `**Breaking:**` and say what breaks, without code or a guide to stay compatible.
2. On `main`, the Release workflow keeps a **"chore: version packages"** pull request up to date: version bump and `CHANGELOG.md`.
3. Merging that pull request publishes to npm (trusted publishing, no token), then tags `vX.Y.Z` and creates the GitHub release with the changelog section and a link to every change since the previous version.

The design notes, milestones and open points are in [PLAN.md](PLAN.md).
