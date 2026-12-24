# Deploying R3e (the indexer receives SIGTERM)

**What was wrong.** On every deploy the outgoing instance was killed without freeing its
lease, so the new one stood by until the TTL ran out. In production on 2026-12-24 (UTC):

| Time | Event |
|---|---|
| 19:55:54 | the new instance stands by |
| 19:55:59 | Railway: `Stopping Container` |
| 19:56:04 | old instance: `npm error signal SIGTERM`, with no `[indexer] shutting down` and no `lease … released` |
| 19:57:31 | the new instance takes the lease, after the 90 s TTL |

`npm start` runs `sh -c "tsx index.ts"`. The signal stopped at npm and the shell and never
reached Node, so the last CU counts (up to 10 s of them) were lost too. Railway also leaves
0 s between SIGTERM and SIGKILL by default.

**What ships.** `indexer/Dockerfile` runs `node --import tsx index.ts` as the container's
main process. `shutdown.ts` frees both leases and flushes the CU counter, 5 s at most, and
logs each outcome. No migration, no new secret, no change to the site.

**Where it deploys from:** the same as R3 (docs/deploy-r3.md). Railway project
`niara-register`, service `Niara-Register`, root `/indexer`, branch `main`.

## 1. Before the deploy: Railway settings

**Recorded on 2026-12-24:** `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=15` was set, and the
service had no custom start command.

1. **Variables:** set `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=15`. It is the time between
   SIGTERM and SIGKILL, and the shutdown needs up to 5 s of it.
2. **Settings → Deploy → Custom Start Command:** it must be **empty**. A start command
   overrides the image's own command, so a leftover `npm start` would put npm back in front
   of Node and undo this change. Copy the current value somewhere first: the rollback may
   need it.

Applying these on their own redeploys the current code, which is harmless: it still waits
for the TTL. With an empty start command that build runs the `start` script of
`package.json`, as before.

*Rollback:* delete the variable and restore the start command.

## 2. Deploy

Merge to `main`. The build log must say that a Dockerfile was detected. If it does not,
check that the root directory is `/indexer` and that no other builder is forced in
Settings → Build.

**This first deploy still waits for the TTL.** The outgoing instance is the old one, which
never sees the signal. Expect the new instance to stand by for up to 90 s
(`EXCHANGE_LEASE_TTL_SECONDS`) and then log `lease … taken`. That is not a failure of this
release.

## 3. Prove the handover on the following deploy

The next deploy is the first one whose outgoing instance has this code. That is the deploy
of the Node version policy commit ("Node version policy checked by a test"): **it is the one
that proves the handover.**

Outgoing instance (the order of the outcome lines varies):

```
[indexer] shutting down (SIGTERM)...
[exchange] lease <exchange lease name> released (<old holder>)
[indexer] shutdown: exchange lease done (… ms)
[indexer] lease register-indexer released (<old holder>)
[indexer] shutdown: register lease done (… ms)
[indexer] shutdown: CU counter done (… ms)
```

Incoming instance:

```
[indexer] lease register-indexer held by another instance — standing by (<new holder>)
[indexer] lease register-indexer taken (<new holder>)
```

The incoming instance retries every TTL/3, so `taken` comes **at most 30 s** after
`released` with the default TTL, instead of up to 90 s. There must be no
`npm error signal SIGTERM`.

If something else shows up:

| Log of the outgoing instance | Meaning |
|---|---|
| `npm error signal SIGTERM` | npm is still in front of Node: the start command is not empty, or the Dockerfile was not used |
| nothing after `Stopping Container` | the drain time is still 0 s, or the signal does not reach Node |
| `shutdown: … failed: …` | the database refused or was unreachable; that lease expires after the TTL |
| `shutdown: … not finished after 5000 ms, abandoned` | the database did not answer in time; same consequence |

`GET /health` on the new instance then shows `indexer.active: true`.

## Rollback

In Railway → Deployments, redeploy the previous deployment, then revert the merge on `main`
so the next push does not bring it back. With the Dockerfile gone, Railway builds as before
and runs `npm start`. The variable can stay. Nothing is lost either way: the cursors are in
the database, and the only effects are the wait for the TTL and up to 10 s of CU counts.
