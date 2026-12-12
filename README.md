# ranger

Ranger walks an orienteer map until the work is done. A map is a `soma graph` work graph kept on a repo's issues. On each tick, ranger claims the decided nodes on the map's frontier, runs each one in a detached worker session, and closes it through the node's checkpoint gate. Research nodes end in a findings commit. Task and build nodes end in a reviewed pull request. Ranger files new work it finds back onto the graph, and it sends only real decisions to the principal.

Ranger implements the walk that soma's `docs/work-graph.md` §5 Phase 2 specifies: the headless tick, the claim announcement, and the close auditor. It adds routing by node kind and the PR review and merge steps that turn a walked graph into merged software. The design lives in [the ranger design document](design/ranger-design.md). Ranger's own map is on this repo's issues, under the `orienteer:map` label.

## Install ranger

Ranger runs on [Bun](https://bun.sh) 1.3 or later and calls `git`, `gh`, and `soma`. It is built for macOS: the scheduled tick and the dashboard run under launchd.

To install a release with [arc](https://github.com/the-metafactory/arc):

```bash
arc install https://github.com/the-metafactory/ranger --pin v0.1.2
```

Arc clones the release, runs `bun install`, and puts a `ranger` shim in its bin directory (`arc config get bin-dir`). Releases are listed on [the releases page](https://github.com/the-metafactory/ranger/releases).

To run ranger from a checkout instead:

```bash
git clone https://github.com/the-metafactory/ranger.git
cd ranger
bun install
bun src/cli.ts --help
```

## Configure ranger

Ranger reads `~/.config/ranger/ranger.yaml`. That file is private to each operator and is never committed. Start from the annotated template:

```bash
mkdir -p ~/.config/ranger
cp ranger.example.yaml ~/.config/ranger/ranger.yaml
```

The config names the maps to walk, the machine account, the principal, and the environment variables that hold each token. It never holds a token itself. [Configuration](docs/configuration.md) lists every section, the credentials ranger needs, and how ranger picks a config path.

## Check a map with scout

`ranger scout` is read-only. It reports each registered map's frontier, its stale claims, and the nodes waiting for the principal, and it writes nothing to the graph:

```bash
ranger scout
ranger scout --json
```

Scout needs a read-only token for every map. It refuses a map whose token is unset or can write. [Scout](docs/scout.md) describes the checks.

## Run ranger on a schedule

Autonomous work runs under the machine account, never under the principal's credentials. Two pieces set that up:

- `ops/bin/ranger.example` is the wrapper that every scheduled run goes through. It reads the tokens from the macOS keychain, clears the caller's environment, and starts ranger. Copy it to `~/bin/ranger`, replace `__USER__`, and make it executable. `RANGER_DIR` in it names the arc install directory (`~/.local/share/metafactory/arc/repos/ranger`). Keep it there, not on a working checkout: the scheduled jobs run whatever code sits in that directory, so a checkout's open branch or unfinished edits would go live on the next tick.
- `ops/launchd/` holds the launchd jobs. `ch.invisible.ranger-tick` runs `ranger tick` every 10 minutes. `ch.invisible.ranger-serve` keeps the dashboard running. `ch.invisible.ranger-escalate` sends the daily digest at 07:30 local time. Copy each one to `~/Library/LaunchAgents/`, replace `__USER__`, and load it with `launchctl load`.

Each tick posts escalation cards, then claims frontier nodes and starts their workers, then sweeps for crashed workers. [The walk](docs/walk.md) covers what a tick claims and how each lane ends.

### Deploy a merged change

Live ranger stays on its old code until the arc install is upgraded. Set the map's `commands.deploy` to the command below and ranger runs it itself once a merged node closes, whether its merge desk or you merged the PR (see `ranger.example.yaml`). A failed deploy is announced in the map's channel and journaled as `deploy-failed`. A merge ranger does not close, such as a PR with no node, still needs it by hand:

```bash
arc upgrade ranger --force
launchctl kickstart -k gui/$(id -u)/ch.invisible.ranger-serve
```

`--force` is needed because a plain `arc upgrade` skips a package whose version has not changed, and ranger's version does not change on every merge. The next tick starts on the new code by itself; the dashboard needs the restart.

The upgrade pulls the install's branch, so the install must track `main`. An install made with `--pin` is detached, and its upgrade fails with "You are not currently on a branch". Put it on `main` once:

```bash
git -C ~/.local/share/metafactory/arc/repos/ranger fetch origin
git -C ~/.local/share/metafactory/arc/repos/ranger checkout -B main --track origin/main
```

### Wait for another repo's release

A worker whose node needs a change that is merged on another repo's main but in no release writes `Needs-release: owner/name` in its blocked report. Ranger then files no prerequisite in the parked node's repo. It records that repo's newest release tag, and each tick queues the node's resume once the newest tag differs. When that repo is one of ranger's maps with `commands.release` set and its base has commits since the tag, ranger runs the command once per base head (see `ranger.example.yaml`). Otherwise it asks the principal once per park in the map's channel.

## Commands

| Command | What it does |
| --- | --- |
| `scout` | Reports every map's frontier, audit, and waiting nodes. Writes nothing. |
| `preview-schedule` | Ranks synthetic fresh claims from stdin. See [planning admission and rollback](docs/planning.md). |
| `preview-plan` | Previews one project allocation using only JSON on stdin. See [the request, examples and decision rules](docs/plan-preview.md). |
| `select-substrate` | Selects a parser substrate from JSON on stdin, with quota refresh and strict caller restrictions. See [the contract](docs/selection.md). |
| `tick` | Runs one bounded pass: escalation cards, then the walk. The launchd job runs this. |
| `walk` | Claims frontier nodes, starts detached `run-node` workers, then sweeps. |
| `run-node <id>` | Supervises one node's worker session and then runs the node kind's steps to its close. |
| `sweep` | Reconciles the journal with crashed workers and stale claims. |
| `escalate` | Posts and edits the decision cards in each map's Discord thread. `--digest` sends the daily digest. |
| `serve` | Runs the local dashboard with [Desk Live work](docs/desk-live-work.md). |
| `job` | Queues, runs, and lists scheduled jobs. |
| `journal` | Shows the journal's workers, events, and health. |
| `merge-gate <id>` | Checks one node's PR against the merge desk's gate. Exits 0 only when the gate passes. |
| `record-review <id> --verdict <file>` | Records a sage review run outside ranger (the saved stdout of `sage review <pr> --post --emit-verdict-block`) as ranger's next review round, so `merge-gate` reads it. The file is the operator's attestation; ranger does not check that sage posted it. Refuses unless its verdict block names the PR's live head. |
| `merge-desk` | Runs one map's merge desk now. |
| `approve-node <id>` | Approves an `approve` node at the version its approval card shows. |
| `build-now <id>` | Claims one walkable node and starts its worker now. |
| `resume-node <id>` | Puts a parked or failed node back in motion. `--when-free` queues it for a free lane. For a rebased node branch with additional commits, Ranger checks GitHub’s authenticated branch activity. A continuous chain of pushes by the configured operator from the saved checkpoint to the current head authorizes recovery. If GitHub cannot establish the chain, inspect the discrepancy and pass `--attest-replay <full-checkpoint-sha>..<full-head-sha>` to authorize that pair. Ranger still verifies every replayed patch and reruns the gates. |
| `stop-node <id> --map <repo#root> --generation <n>` | Stops one exact active worker generation and prints one JSON result (`state`: `stopped`, `already-stopped`, `stopping`, `unknown`, `superseded`, `not-active` or `refused`). The row becomes `stop-requested`, so ticks, sweep and queued resumes leave it alone until `resume-node`. Exit 0 only for `stopped` and `already-stopped`. |
| `resume-run` | Clears the dead-man pause. |
| `drain` | Stops new claims on the visual lane or on one headless map. `--off` lifts it. |
| `trust-git` | Lists changes to a canonical checkout's git config and hooks, and records a known-good state. |
| `remote-test` | Operator tooling for the private remote test executor. |

`ranger <command> --help` lists each command's options.

## Documentation

[The docs index](docs/README.md) lists every document. Start with these:

- [Configuration](docs/configuration.md): `ranger.yaml`, credentials, and the tick run ledger.
- [The walk](docs/walk.md): claims, the research and implement lanes, and proposals.
- [Lanes and the resume queue](docs/lanes.md): resource lanes, drains, host load, and queued resumes.
- [Observation intake](docs/intake.md): turning the principal's Discord mentions into graph nodes.
- [Scheduled jobs](docs/jobs.md): skills that ranger runs on a lane, outside the graph.
- [The dashboard](docs/serve.md): `ranger serve` and the verbs it runs.

## Rules ranger keeps

- Ranger changes the graph only through the `soma graph` verbs, never with raw tracker writes.
- Autonomous ticks run under the machine account. A tick refuses to change the graph when its identity resolves to the principal.
- `propose` and `approve` nodes go to the principal. Ranger never takes the principal's side of a decision.
- Claims start without a veto window. Anything blocked waits for the principal (node #7).

## Develop ranger

```bash
bun run test        # unit and end-to-end tests, four files at a time
bun run typecheck
bun run lint
```

The tests run against fake `soma`, `gh`, and worker fixtures. [AGENTS.md](AGENTS.md) lists the rules that agents working in this repo most often break, and the check that enforces each one.

## License

MIT. See [LICENSE](LICENSE).
