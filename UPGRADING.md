# Upgrading the fork

An agent brings every `overlay/*` branch and `local` up to upstream `origin/main`, rebuilds, rehearses the build on a copy of real data, publishes to `fork`, and deploys it. A T3 scheduled task runs this daily in the "t3code upgrades" thread; the scheduled prompt says who to escalate to. Read [VENDOR.md](VENDOR.md) first: the overlay model and its git rules apply here. Then read `~/.t3/code/upgrades/standing-rules.md` before `preflight`: rules fire has set for every run, on top of this runbook.

Every step is a command of `scripts/upgrade.mjs`, run from the main checkout:

```sh
cd ~/vendor/t3code && node scripts/upgrade.mjs <step> [args]
```

Each step records its outcome in `~/.t3/code/upgrades/<run>/state.json` and rewrites `report.md` beside it. Commands may overlap: a save keeps what other commands recorded meanwhile, and `check` drops its result if the branch moved while it ran. Logs, patch comparisons, and screenshots go in the same folder. Steps refuse to run before the steps they depend on have passed. The report is how fire checks your work, so every judgment call goes into it through a `--note`. Write any note with an apostrophe or a line break to a file in the run folder and pass `--note-file <path>` instead (`-` reads stdin): the shell your harness runs may be macOS's bash 3.2, which cannot parse a heredoc inside `"$(...)"`. Build and test steps write to log files and print only a summary and the tail of a failure; give them a 30-minute command timeout.

Upstream stays fixed for the whole run. `preflight` pins the commit it fetched as `upgrade/main` (`refs/remotes/upgrade/main`, which belongs to no remote), and every step uses that instead of `origin/main`, because T3's own background fetches move `origin/main`. To take newer commits partway through, run `sync --refetch`: it moves the pin, predicts conflicts and risks again, and makes the later steps stale. The backup tags and intent diffs still compare against the overlays as they were before the run. By hand, `mise run sync` still fetches and uses `origin/main`.

## The run

1. `preflight`. Confirms the previous deploy went live, checks that no worktree has uncommitted changes (one that only lags its branch, because a commit was made from another worktree, is refreshed and noted), fetches, updates the Droid CLI (see [Droid](#droid)), and takes over the requests waiting in the inbox (see [Requests](#requests)). Exit codes:
   - `10`: up to date and no requests. Reply "t3code is up to date" and stop. If preflight's Droid line says anything but "is current", add it to the reply.
   - `3`: the run is blocked. If it was already escalated, say it is still waiting and stop. Otherwise escalate.
   - `4`: a run is in progress. It is this thread's own unfinished run: `preflight --resume`, then continue from the first step that has not passed.
   - `5`: the previous deploy is not live yet, usually because T3 has not been idle. It lists the busy threads; one waiting on a question stays busy until someone answers it. Stop, and name any thread other than this one in your reply. Escalate if it is more than 20 hours old.
   - `1`: something is in the way, such as uncommitted changes in a worktree. Report it and stop. Never clean, stash, or commit other people's work.
2. `plan`. Tags every overlay and `local` (`ember-backup/<run>/<name>-pre-upgrade`), predicts conflicts, and flags upstream risks: new migrations, toolchain changes, lockfile and external-package changes, files both upstream and an overlay changed, and upstream commits to the Pi provider (see [Pi provider](#pi-provider)). A toolchain change: see [Toolchain](#toolchain). If the report lists requests, handle them now: see [Requests](#requests).
3. `sync`. Re-overlays every overlay that merges cleanly. Exit `2` lists the ones that conflict. If git-overlay stops on an overlay, the sync task exits `3` and sync stops there. If a staging branch was left, sync names it: finish that checkout with resolve, `git add`, then `bash ~/code/git-overlay/git-overlay --continue`. If you resolved conflicts by hand, record them with `resolved <overlay> --note`. Then run `sync` again. With no staging branch left, read the log sync prints, fix that cause, and run `sync` again. Other non-zero exits, such as `1` for conflicts, are handled as before.
4. For each conflicting overlay: `resolve <overlay>`. Fix the conflicts in `~/vendor/t3code-worktrees/upgrade`, `git add` the files, and finish with `bash ~/code/git-overlay/git-overlay --continue` from that worktree. Then `resolved <overlay> --note "<what conflicted, what you kept from each side, and why>"`. Follow the [conflict rules](#conflict-rules).
5. `intent`. Compares each overlay's change before and after the sync, ignoring line numbers. Read every intent diff it lists. A diff from upstream moving code around is fine. A diff that changes what the overlay does needs a reason. Record what you found: `note <overlay> "<text>"`.
6. `check --flagged`. Runs `vp run check:changed upgrade/main` on every overlay that was hand-merged, hand-fixed, or changed in intent.
7. `rebuild`. Rebuilds `local`, installs, builds, smoke-tests, checks for leftover conflict markers, and then checks that no overlay merge dropped a side. See [Dropped lines](#dropped-lines).
8. `check local`. The same checks on the combined build. This catches overlays that merged cleanly but broke against the new upstream.
9. `rehearse`. If upstream added migrations, it first runs them on an exact copy of the live database. Then it copies recent projects and threads into the run folder and starts the new build on them, on a port in 3790-3799.
10. `ui`. Opens the rehearsal server in a headless browser, checks that the sidebar lists a thread, that a thread with tool calls shows one of its own messages (matched by message id), and that no page error goes uncaught, and saves screenshots. Open the screenshots and look at them: a page can pass the checks and still be broken.
11. `rehearse-stop`.
12. `publish`. Pushes the overlays (never forced) and `local` (with a lease) to `fork`, then confirms the remote matches.
13. `deploy`. Backs up the live database to `~/.t3/code/backups`, swaps the build into `dist/current`, and checks it is the rehearsed build. The daemon restarts T3 onto it once T3 is idle. This thread's own turn keeps T3 busy, so the restart happens after you finish; the next `preflight` (or `verify-deploy`) confirms it. `deploy` lists the threads busy right now; a thread waiting on a question holds the restart until someone answers it, so name it in your reply.
14. Reply with the summary below and stop.

## Failures: ours or upstream's

VENDOR.md's [Upstream vs. Ours](VENDOR.md#upstream-vs-ours) decides this. Failures in code no overlay touches are upstream's: never fix them.

`check`, `baseline`, and `test` run their commands in a write sandbox: mise's `--deny-write` lets them write only inside the checkout, the system temp dir (passed to them as its real path, not macOS's `/var` symlink), and pnpm's cache. Each command also gets a throwaway HOME (a fresh dir in the temp folder, deleted when the command exits), so tests that build paths under the user's home and tools that read its dotfiles neither see fire's profile nor leave anything in it. HOME is set after the sandbox boundary, so mise still resolves its tools from the real home; pnpm's cache and playwright's browsers stay pointed at the real ones, so nothing re-downloads into the throwaway home. A failure with a permission error (EPERM, "Operation not permitted") means the code was writing outside those places; note it with `accept` or a `note` as below, and never rerun it unsandboxed. An unsandboxed test can write anywhere: on 2026-12-05 one wrote a git hook into fire's global hooks folder and broke `git checkout` machine-wide.

Any test or check run outside `upgrade.mjs` during an upgrade uses the arguments from `sandboxArgv` in `scripts/upgrade-sandbox.mjs`. Never write the `mise x` line by hand. A hand-written one on 12-22 had no throwaway HOME, kept `GIT_CONFIG_PARAMETERS`, and blocked the network, so its failures were not comparable.

- A failing test: `node scripts/upgrade.mjs test <test files>` runs `vp test run` on them — never `vp test run` directly, and never a bare glob. `test` refuses an empty file list or any argument that is not an existing file of the checkout: vitest with no file arguments runs every test file in the suite, which is what a glob that matched nothing becomes inside `$(ls ...)`; the existence check also catches a literal unmatched glob. It runs in the upgrade worktree as checked out; `--local` runs it in the main checkout. To tell ours from upstream's, `baseline <test files>` runs them on plain `upgrade/main`. If it fails there too, it is upstream's: `accept <step|overlay> --note "<why>"`.
- A failure in a file an overlay changes is ours. `fix <overlay>` checks the overlay out in the upgrade worktree. Make the smallest change that restores the overlay's behavior on the new upstream, commit it there (`type(scope): subject`, one concern per overlay, never `--no-verify`), and run `fixed <overlay> --note "<what broke and how you fixed it>"`. Then `check <overlay>`, `intent`, `rebuild`, and `check local` again. If the overlay turns out to need no change, `fixed <overlay> --unchanged --note "<why>"` gives the branch back to its own worktree and leaves the later steps as they were.
- A test that fails once and passes on a rerun: note it as flaky with the test name.
- A failed `ui` check where the screenshots show the page is fine (for example, a sidebar title the check could not match): `accept ui --note "<what the screenshot shows>"`.

## Conflict rules

In the upgrade worktree's merge, "ours" is upstream (`upgrade/main`) and "theirs" is the overlay. Go ahead without asking when:

- Upstream renamed, moved, or reformatted code the overlay changes. Reapply the overlay's change to the new code.
- Both sides added different things in the same place, such as a provider each in the same list, or new fields in a contracts schema. Keep both.
- Both sides changed different dependencies in a `package.json`. Keep both. If both changed the same dependency, take upstream's version unless pinning it is the overlay's purpose.
- `pnpm-lock.yaml`: never merge it by hand. Resolve every `package.json` first, then `git checkout upgrade/main -- pnpm-lock.yaml`, run `pnpm install --lockfile-only` in the upgrade worktree, and `git add` the result. Its diff against `upgrade/main` should only add the overlay's own packages.

  **Exception: an overlay that adds a provider package.** Regenerating can change unrelated packages, even on a clean `upgrade/main`. If the diff has any removed line, or adds packages the overlay does not own, build the file this way instead:

  1. Resolve every `package.json`. Then `git checkout upgrade/main -- pnpm-lock.yaml`.
  2. Under `importers`, add the new package's workspace link to `apps/server` and `packages/client-runtime`.
  3. Add the `packages/provider-<name>` importer. Take the list of dependencies from the package's own `package.json`. Copy each external entry exactly from an importer that already has it.
  4. If an external dependency is not already in upstream's lockfile at a matching version, stop and escalate. Never write a `packages` or `snapshots` entry by hand.
  5. `git diff --numstat upgrade/main -- pnpm-lock.yaml` must show 0 removed lines and only the lines from steps 2 and 3. (Droid and Prime were 37 added, 0 removed.) Every patch hash must match `upgrade/main`'s.
  6. Run `pnpm install --frozen-lockfile`, with network and outside the sandbox. It must pass without changing the file.
  7. Run the package's tests with `upgrade.mjs test`.

- A generated file, such as a model manifest: merge both sides' entries, or rerun its generator if it has one.
- i18n catalogs (`apps/{web,mobile}/src/i18n/translations/*.json`): keep both sides' keys. Since the GT v12 re-hash the generator writes keys in source order instead of appending new ones at the end, so hand-placing a block cannot hold and there are no per-overlay anchor keys. Resolve the source files first, then rerun the generator in that app (`vp run i18n:generate` in `apps/web` or `apps/mobile`) and `vp fmt` the catalogs, which is what `i18n:check` asks for when a catalog is out of date. Regenerating rewrites the whole file, so its reorder churn is expected. Key order does not matter to the app or to `i18n:check`, which only wants `gt generate --check` clean and every catalog to have the same keys as `en.json`: a missing key and a stale key both fail it. Never leave an overlay's keys at the end of a catalog.
- Upstream now does what the overlay did. Take upstream's version and drop the overlay's copy. Say so in the note and in your reply, so the supervisor can confirm upstream covers it and file the retire request. Never delete a branch; `retire` is the only way an overlay goes, and only when a request asks for it.
- The overlay needs a small compile fix for an upstream API change, such as a renamed import or a new required argument with an obvious value.

Block and escalate when:

- Upstream rewrote or removed what the overlay patches, so keeping the overlay's behavior needs a new design.
- Your resolution would change what the overlay does.
- A migration conflicts, or an overlay's migration and upstream's want the same number.
- The resolution would rename, retype, or remove a field either side already had in a `packages/contracts` schema.
- A rehearsal shows broken behavior that you cannot trace to one overlay.
- You are unsure. A day's delay costs little; a wrong merge deployed to fire's daily driver costs a lot.

Before you block on a judgment call, try the option you would recommend: apply it in the upgrade worktree, then run the typecheck and the affected tests. If both pass and it keeps what the overlay does, keep it, say in the `resolved` note what you weighed, and list it for review in your reply. Block only if it fails or you are still unsure, and put what you tried in the escalation. If you can't typecheck or test yet (for example, before the lockfile is merged and installed), record what you chose and why, keep going, and check it as soon as the install is done.

### Conflicts between overlays

Overlays are merged into `local` one at a time (alphabetically), so two overlays that change the same lines can conflict there even after each merged cleanly with upstream. `rebuild` then stops with the main checkout mid-merge on `local`. Resolve the files there by the same rules, keeping both overlays' behavior, `git add` them, and `git commit --no-edit`. rerere records the resolution. Then run `rebuild` again: it rebuilds `local` from scratch and rerere replays your resolution. Record it with `note local "<files and what you kept>"`. If `pnpm install --frozen-lockfile` fails because the merged lockfile is out of date, block: `local` takes merge commits only.

While it merges, `rebuild` installs dependencies whenever the merged lockfile or manifests changed, so the commit hook sees the versions the code needs. A warning about a failed install between two merges matters only if the commit after it fails too.

A conflict in `apps/server/src/provider/agentContextBudget.json` does not stop `rebuild`: its numbers must be what `AgentContextBudget.test.ts` measures, so never pick a side by hand. The merge takes both sides' changes (ours + theirs - base), and after the last merge `rebuild` runs the test and, if the sum is off, commits the measured values as `chore(agents): measure the context budget after overlay merges` on `local`.

`rebuild` ends by regenerating the i18n catalogs from the merged source. When they changed, it commits `chore(i18n): regenerate catalogs after overlay merges` on `local`, and that commit is expected.

### Dropped lines

A wrong conflict resolution can silently lose one overlay's work, and rerere replays it on every later run. So after the build, `rebuild` checks every merge on `local`: each line either side added must still be in the merge, unless the other side deleted or changed the line it replaced. It reports the overlay, the file, and the lines, and records the `verify-merges` step as failed; `rehearse` and `publish` refuse until it passes. Read each one with `git show --remerge-diff <merge> -- <file>`, which shows what the resolution changed.

- Work was lost: rerere remembers the bad resolution, so `git rerere forget <file>` while the conflict is open again (merge the same two commits), resolve it properly, and `rebuild`.
- Nothing was lost (the resolution rewrote the lines, for example to use the other side's new name): `accept verify-merges --note "<what you checked>"`. Those exact dropped lines are remembered in `~/.t3/code/upgrades/reviewed-merges.json` and do not stop later runs.

`node scripts/upgrade.mjs verify-merges` repeats the check in a run. `node scripts/upgrade-merges.mjs [base] [tip]` runs it by hand, with no run.

## Toolchain

When `plan` reports a changed `engines` or `packageManager` in `package.json`, update the pins in `.mise.toml` to match: `fix overlay/dev-infra`, edit, commit `chore(infra): track upstream's node <version>`, `fixed overlay/dev-infra --note "..."`, then `mise install` in the main checkout before `rebuild`. `deploy` regenerates the runtime shim when the node path moves. A version mise cannot install is a reason to block.

## Droid

Droid updates itself only from its own terminal UI, so a Droid that only T3 runs never updates, and new models ship inside the CLI. `preflight` updates `~/.local/bin/droid` every day, even when upstream has nothing new, and copies the version it replaces to `~/.t3/code/backups/droid/` (the last two are kept). It then asks the new Droid for every `droid.*` method the adapter in `packages/provider-droid` calls, without running any, and for its model list. If a method is gone or no models come back, it puts the old version back and later runs skip that version. Either way it prints one Droid line; it never blocks the run. T3 picks up the new models within five minutes.

That check cannot see a method that changed what it does. If Droid threads in T3 break after an update (turns hang, fail, or lose events), put the previous version back and hold updates: `droid-restore --note "<what broke>"` (or `droid-restore <version> --note ...` for an older backup). Later runs never reinstall the version it replaced, but they do try newer ones. `droid-release` lets updates resume once the adapter is fixed. Holds and skips live in `~/.t3/code/upgrades/droid.json`.

## Pi provider

`packages/provider-prime` (the `prime-agent` overlay) began as a copy of `packages/provider-pi`, so a fix upstream makes to Pi never reaches Prime by itself. One that went unported crashed the server. `plan` lists every upstream commit in the run that touched `packages/provider-pi`. For each one, read the Pi part (`git show <sha> -- packages/provider-pi`) and look for the same code in `packages/provider-prime`; only the Pi part matters, since the merge already brings the rest. Prime's protocol differs in places (no settled event, no entry listing, Python cells as well as shell, a shared daemon), so some fixes do not map. Don't port during the run: name each commit in the reply as applies, not applicable, or unsure, and for every one that applies or that you cannot rule out, `ask "Port <sha> (<subject>) to packages/provider-prime: <what Prime still does wrong>"` so the next run ports it with a test.

## Requests

fire, or an agent on fire's behalf, leaves work for the next run without waking this thread: `ask "<text>"` (or `--note-file <path>`) puts a request in `~/.t3/code/upgrades/inbox.json`. `ask` alone lists the inbox, and `unask <id>` takes one back out. A request can wait for a given upstream change: `ask --after "(#50276)" "<text>"` stores the text, and `preflight` takes the request only once a commit whose message contains it is on origin/main, leaving the rest in the inbox for a later run. The next `preflight` takes every waiting request into its run, even on a day upstream has nothing new; requests asked during a run wait for the next one.

Handle each request after `plan`, by the same rules as the rest of the run: anything you are unsure about, block and escalate. Close each one with `done <id> --note "<what you did>"` or `decline <id> --note "<why not>"`; `publish` refuses while one is open. If upstream had no commits and no request changed an overlay, there is nothing to build: once every request is closed, `abandon "only requests; nothing to build"`.

To retire an overlay a request names: `retire <overlay> --note "<request id and who approved it>"`. It tags the overlay as `retired/overlay/<name>` at its last commit that still changed something, so the tag shows the change on the upstream it last applied to, and deletes the local branch. Then `rebuild` and the rest of the run as usual; `publish` pushes the tag and a `retired/overlay/<name>` branch to `fork` and deletes `fork`'s `overlay/<name>`.

## Blocking and escalating

`block "<reason>"` stops the run. Every later step and preflight refuses until someone runs `unblock "<who decided what>"`, or `abandon "<why>"` to drop the run. Overlays already synced stay synced either way. `abandon` puts open requests back in the inbox and undoes any retirement not yet published.

To escalate, block first, then send one message to the thread the scheduled prompt names. Include the run id, the report path, the question, the options you see, and the one you recommend. Then stop. The answer arrives as a new message in this thread: unblock with what was decided, and continue.

## If the deploy goes wrong

The daemon falls back on its own (current, then bak) when a build fails its health check, and `verify-deploy` then blocks the run. To go back by hand: `mise run swap-back`, or [Going back after a migration](#going-back-after-a-migration) if the new build migrated the database. The `ember-backup/<run>/*` tags hold every branch as it was before the run. A Droid update that broke T3: see [Droid](#droid).

### Going back after a migration

A build refuses a database that a newer build has migrated. So once an upgrade has run a new migration, neither the daemon's fallback nor `swap-back` alone gets the old build running. The database has to go back too.

Before the daemon first starts a new build, it copies the database to `~/.t3/code/userdata/backups/statev2-<date>_<time>.sqlite` and keeps the newest two. If it cannot make the copy it does not start the new build, and `daemon.log` has a `Database backup failed` line saying why.

**Everything written after the copy is lost**: every message and thread change since then. So this is fire's call, never yours.

```sh
cd ~/vendor/t3code
mise run daemon-status            # note the commits of current and bak
mise run daemon-stop
cd ~/.t3/code/userdata
lsof statev2.sqlite               # must print nothing; if it lists a server, wait for it to exit
ls -l backups                     # pick the newest copy made before the new build started
backup=backups/statev2-<date>_<time>.sqlite
aside=migrated-$(date +%Y%m%d-%H%M%S)
# Moves the -wal and -shm files too; next to the older copy they would corrupt it.
mkdir "$aside" && mv statev2.sqlite* "$aside"/ && cp "$backup" statev2.sqlite
cd ~/vendor/t3code
mise run swap-back                # only while current is still the build to leave
mise run daemon
mise run daemon-log               # "Server healthy"
```

That start makes one more copy, of the restored database, because the build changed again. Keep the `migrated-*` folder until T3 is confirmed good, then ask fire before deleting it: it is the only place that still has what was written after the copy. The older copies in `~/.t3/code/backups` come from the `deploy` step, which can be hours before the restart, so restoring one loses more.

## When a run dies

A turn can die partway through a step, most often when the network drops and takes the provider connection with it. The run stays `running` in state.json, and the upgrade worktree keeps whatever was half done. The daemon runs `scripts/upgrade-watch.mjs` every five minutes. Once GitHub and Factory have answered two checks in a row, it sends this thread one message to pick the run back up: only when the thread's last turn failed within the last 12 hours, only while today's run is unfinished (or today's turn failed before preflight could start one), and at most twice a day. Treat that message like the scheduled prompt: `preflight`, then `preflight --resume` on exit 4. A conflict resolution left half done was never checked; read it before you stage it.

The watcher also power-cycles Wi-Fi when nothing answers, Wi-Fi has been on with no address for ten minutes, and no other interface (ethernet) holds the default route. It does this at most every 30 minutes.

Both are switched on in `~/.t3/code/upgrades/watch.json`: `{ "threadId": "<this thread>", "resume": true, "wifiRescue": true }`. With no file, or both off, the watcher does nothing. It logs what it does to `~/.t3/code/upgrade-watch.log` and keeps its counters in `~/.t3/code/upgrades/watch-state.json`.

## The reply

Keep it short. fire reads it on a phone.

```
t3code upgrade <run>: deployed | up to date | blocked
- upstream: <n> commits (<old>..<new>)
- overlays: <n> clean; resolved: <names>; fixed: <names>; absorbed: <names>; retired: <names>
- droid: <preflight's Droid line>
- requests: #<id> done | declined (<one line each>) | none
- accepted failures: <step: reason> | none
- deploy: waiting for T3 to go idle; the next run confirms it[; held by "<thread>", waiting on a question since <time>]
- report: ~/.t3/code/upgrades/<run>/report.md
```
