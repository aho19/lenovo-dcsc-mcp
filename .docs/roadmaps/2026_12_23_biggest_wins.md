# Biggest wins: what was measured, built and ruled out

**Date:** 2026-12-23 · **Status:** delivered in PRs 17 to 25. The next bets below are not started.

The goal was faster builds, fewer wrong claims by agents and less code. How DCSC behaves, which explains
most of these results, is in [context](../context.md#how-dcsc-behaves).

## Result

An agent (Claude Sonnet, medium effort) got each prompt with only this server, three times per version.
Medians, before → after:

| Prompt | Seconds | Tool calls | Input tokens (k) | Cost ($) |
|---|---|---|---|---|
| Single server | 181 → 145 | 30 → 21 | 630 → 423 | 0.35 → 0.29 |
| GPU server | 214 → 156 | 49 → 43 | 884 → 698 | 0.45 → 0.43 |
| Cluster with licences and support | 185 → 169 | 31 → 26 | 677 → 435 | 0.39 → 0.33 |
| Full rack | 439 → 334 | 63 → 45 | 1,867 → 1,120 | 0.67 → 0.49 |
| Storage | 107 → 110 | 31 → 28 | 511 → 362 | 0.30 → 0.28 |
| Import and change | 81 → 59 | 10 → 11 | 130 → 126 | 0.12 → 0.12 |
| Vague request | 145 → 96 | 25 → 12 | 465 → 191 | 0.31 → 0.19 |
| Impossible request | 57 → 56 | 15 → 10 | 140 → 92 | 0.11 → 0.09 |
| **Sum** | **−20%** | **−23%** | **−35%** | **−18%** |

Read these with care:

- Only the vague and GPU prompts were run again after the PR 19 fix. Before that, all eight gave −8% time,
  −17% calls, −26% tokens and −11% cost.
- Three runs vary a lot. One GPU run took 465 s, 117 s of it in a single DCSC request.
- The last fixes (Auto-Correct switched off without a recalculation, preconfigured models sent alone) were
  checked live but not benchmarked, except for one run of the vague prompt on the merged code: 102 s, 12 calls. The
  browser parity harness was not run.

Builds still take minutes. The time goes to DCSC's recalculations and to the agent itself, so the way to a
faster build is fewer of both.

## Candidates, ranked

| # | Candidate | Who gains | Measured or observed | Confidence | Upkeep | Outcome |
|---|---|---|---|---|---|---|
| 1 | Keep the parts DCSC adds itself | Users | $13,007.50 of adapters vanished from an SR675 V3 on `main` | High | +78 −16 lines | Built |
| 2 | Run Lenovo's rule solver inside configure | Users, agents | Rule errors after the first edit: 5, 5, 4 → 0 | High | 838 lines fewer, one tool fewer | Built |
| 3 | Break the price down | Users | Unexplained lines of $59,667 to $79,317 → none | High | Small | Built |
| 4 | Let the first change stand in for the launch recalculation | Users, machines | First configure 40 to 48% faster | High | Small | Built |
| 5 | Find parts in the launch reply | Agents | Single server 30 → 21 calls | Medium | Small | Built |
| 6 | Say which modes have Auto-Connect, and report removed cables | Agents, users | About 60 calls by hand, about 10 with Auto-Connect | High | Small | Built |
| 7 | Wait out short pauses, refuse family IDs | Agents | One run made about 60 useless retries | High | Small | Built |
| 8 | Hardware and software in one configure | Agents | 6 failed calls in 3 cluster runs → 0 | High | Small | Built |
| 9 | PCI wizard in one read | Agents | 4 to 6 paged calls → 1 | High | Small | Built |
| 10 | Honest AI Express hint | Users | `main` said the H200 did not exist | High | None | Built |
| 11 | Pass on DCSC's reason for a rejected switch | Agents | One 451 s run came down to this | High | None | Built |
| 12 | Delete one-off scripts | Maintainers | 6,504 lines | High | Less | Built |
| 13 | Text query for network devices, one `ports` parameter | Agents | Repeated `ports` errors on `main` | Medium | None | Built |
| 14 | Do not recalculate when Auto-Correct is switched off | Agents, machines | 18.2 → 0.1 s with three servers | High | None | Built |
| 15 | Warn which switches have no fitting cable before one is chosen | Agents | Same 451 s run | Medium | Medium | Next bet |
| 16 | Detect Lenovo changes on a schedule | Maintainers | The offline miner found 34 new paths and 1 gone | High | A scheduled job | Needs approval |
| 17 | Find drives, memory and power supplies across servers | Users | Seen in storage and GPU runs | Medium | Medium | Next bet |
| 18 | Cache launch trees on disk for a day | Users, machines | Saves about 3 s per launch; stale prices are the risk | Medium | Medium | Later |
| 19 | Prefer the plain section over the RAID array one | Agents | M.2 RAID array errors in several runs | Medium | Small | Later |
| 20 | Suggest 230 V when the power supplies need it | Users | Seen once | Low | Small | Later |
| 21 | Flag server copies without the network topology | Agents | One rack run | Medium | Small | Later |
| 22 | Retry launch, validate and export on a dropped connection | Agents | An outage cost two runs 140 s or more | Medium | Small | Later |
| 23 | Archive an unreadable workspace with its values; only `doc.json` is kept and `blobs/` is deleted | Users | Read in the code | High | Small | Later |
| 24 | Compress saved workspaces | Machines | 60 → 5 MB for a rack, but older versions would delete the values | High | Medium | Dropped |
| 25 | HTTP compression | Machines | 8 times fewer bytes, no time gained | High | None | Dropped |
| 26 | Remove the `service.ts` facade | Maintainers | Large test churn, no behaviour gained | Medium | Less | Dropped |
| 27 | Default `kind` for export, drop repeated `next` hints | Agents | About 230 bytes a reply | Low | None | Dropped |
| 28 | Unreasonable: our own rule solver | Users | Lenovo's solver answers in 0.5 to 1 s and is right by definition | High | Very large | Dropped |
| 29 | Unreasonable: about 10 tools instead of 40 | Agents | Definitions cost 54 KB once; wrong tool choice was not a cause of errors | Medium | Large rewrite | Dropped |
| 30 | Unreasonable: repair several ways in parallel | Users | Breaks the one-request pacing, and Lenovo's solver made it moot | High | Large | Dropped |
| 31 | Unreasonable: one server process for all sessions | Machines | Startup is about 225 ms; nothing to win | High | Large | Dropped |
| 32 | Unreasonable: ship ready-made builds | Users | Parts and prices change weekly, so it risks stale claims | Medium | Constant | Dropped |

## Why the closest calls were dropped

- **Compressing saved workspaces:** a server that still runs an older version cannot read the new values, so it
  archives only `doc.json` and deletes `blobs/`. It would take two releases, the first of which only reads the new
  format, or candidate 23 first.
- **HTTP compression:** replies shrink eightfold, but DCSC's calculation time dominates.
- **Our own rule solver:** Lenovo's answers in 0.5 to 1 s and is right by definition.

## Open decisions

- Whether a recurring job should run `npm run mine` to report changes in Lenovo's API. A manual run found 34 new
  paths and one removed, none of which this server calls.
- Whether [the old history file](../context-2026-10-30-history.md) can be deleted.
- Whether the benchmark moves into the repository (draft PR on `chore/agent-benchmark`).
