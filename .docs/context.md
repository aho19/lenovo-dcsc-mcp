# Current project context

Updated 2026-12-23. Describes the delivered state after the 2026-11 review and cleanup
([plan](roadmaps/2026_11_01_review_cleanup_plan.md), [Phase 3 design](roadmaps/2026_11_01_phase3_design.md))
and the 2026-12 improvements ([results, ranked candidates and next bets](roadmaps/2026_12_23_biggest_wins.md)).
Earlier investigation logs are preserved in [historical context](context-2026-10-30-history.md);
do not infer current behaviour or limitations from them.

## What this is

A local, anonymous stdio MCP server that drives dcsc.lenovo.com through the JSON API its web app
uses. Goal: one MCP action per anonymous website action, with small, agent-friendly responses.
List prices only, not partner quotes. The parity target is [website-actions.md](website-actions.md).
Delivery rules are in [CONTRIBUTING.md](../CONTRIBUTING.md) and [AGENTS.md](../AGENTS.md).

## Architecture

Layers, top to bottom:

- `src/mcp` - the MCP surface. `server.ts` starts the stdio server; `tools.ts` wires the 40 tools,
  registered by one module per website area (`*Tools.ts`: catalog, configuration, session, rack
  layout, fabric/power, manual cabling, power control, storage, standalone basket, import/export,
  VLH, validation, reconciliation, recovery, reference solutions, wizard). Handlers stay thin and
  wrap work in `guard()` from `toolSupport.ts`. `service.ts` composes the `src/app` workflows.
  `continuations.ts` carries paging for large results.
- `src/app` - feature workflows used by `service.ts`, one module per website area (launch,
  catalog, configuration view, workspace view/refresh, rack, network, cabling, storage, power,
  standalone, import/export, validation, VLH, reconciliation, compare). `runtime.ts` holds the shared
  dependencies.
- `src/domain` - DCSC features: zod wire shapes, request builders and reductions. No I/O.
- `src/session` - in-memory sessions and workspaces (`SessionStore`), persistence and recovery.
- `src/http` - the only place that talks to DCSC (`DcscHttpClient.send`). Only this layer imports
  `undici`; 5xx bodies are redacted, HTTP 499 is never retried and starts a cooldown ladder, and a
  5xx on a POST raises an ambiguous-state error.
- `src/files` - the artifact store; every file the MCP writes goes through it.
- `src/config`, `src/model`, `src/schemas`, `src/util` - settings, shared types and helpers.

### State and persistence

- Sessions are configurations or workspaces. DCSC keeps no server-side session, so the client owns
  the configuration and posts it back on every mutation.
- Each workspace persists to `workspaces/<id>/doc.json` plus content-addressed values under
  `workspaces/<id>/blobs/`; `doc.json` is renamed into place last. `workspace-index.json` lists the
  saved workspaces. All of it lives under the state directory (`src/session/persist.ts`).
- `metadata/` in the same directory keeps solution modes, catalogs and fabric options for a day
  (`src/files/metadataCache.ts`). It can be deleted at any time.
- Published workspace and configuration state is deep-frozen and shared with history. Changes happen
  only inside `sessions.transact(...)` on a draft; an in-place edit throws. Rejected operations leave
  revision, history and persisted state unchanged.
- Mutation tools take one handle (`session`) and `expectedRevision`; a stale revision fails before commit.
- Legacy or damaged saved designs are quarantined and handled through `dcsc_reconcile_workspace`
  and `dcsc_recovery_export`. A workspace that cannot be read at all is archived as `doc.json` only; its `blobs/` are
  deleted.

## How DCSC behaves

Measured live in 2026-12, and in part read from the website's published code. Each point cost a wrong turn once.

- **Recalculations dominate every build.** `/ctos/autoDerive` takes 4 to 8 s and gets the whole configuration each
  time. Only fewer recalculations make a build faster. The first hardware change after a launch makes DCSC
  recalculate everything, so the launch itself waits with it (`settle` in `src/app/launch.ts`).
- **DCSC adds parts of its own** (cords, boot drives, adapters) and records them in `autoDerivedResults`. A selectable
  part sent back with `derived: true` is dropped, and the record keeps it from returning. Without the record, DCSC
  puts back a part the user removed. So send these parts unmarked, and always send the record.
- **A preconfigured model (LFO) is sent on its own.** In a whole-workspace request it gets HTTP 404.
- **Auto-Correct is a separate request.** `/cto/hardware/autoFix` solves the rules before the recalculation, and leaves
  the sections it is told to lock alone. `/ctos/autoDerive` does not solve them.
- **General Purpose mode has no Auto-Connect.** HPC and AI - Systems has it. This follows from the mode's
  `systemFunctionList`.
- **AI Express mode hides parts.** The SR675 V3 opens in it and then shows no H200, which Full Mode does offer.
- **Asking for the product list of a product family always gets HTTP 500.** Search lists those products.
- **DCSC cannot import a file over 10 MiB** (HTTP 413, "Maximum upload size exceeded"; measured 2026-12-23), but its
  export writes larger ones: rack quantity 16 of an NVL72 rack gave 17 MB, because every copy becomes line items. The
  XML carries a checksum, so it cannot be trimmed afterwards ("The XML is modified"). The Excel export of that design
  is small and imports, but lost the rack quantity, the rack contents and 118 parts. So `dcsc_export` refuses such a
  file and the design has to be split (`src/domain/uploadLimit.ts`).

## Verification

- `npm run check`: typecheck, lint, unit tests (`test`, offline, committed fixtures), offline
  contracts, build, stdio smoke.
- `npm run contract:live`, `scripts/conformance.ts` and `scripts/verify-fixes.ts` hit dcsc.lenovo.com. `npm run mine`
  diffs the live SPA bundle against the previous baseline at zero API cost.
- Parity harness `scripts/parity`: runs the same website action in a headless Chromium browser and
  through the MCP over stdio, and computes pass, fail or blocked from the comparison. Cases are in
  `scripts/parity/cases`; run `npm run parity -- <case|tag|all>`. Exit 1 is a failed assertion, exit 2
  a blocked upstream capability; blocked is never reported as passed.
- A capability counts as delivered only when the browser run and the MCP run produce matching state or
  artifacts. Run live gates serially: DCSC's WAF answers load with HTTP 499 cooldowns.

## Removed in the cleanup

AI configurator, memory wizard, CFXML validation, P2P and Power XLS exports (GROUP_XLS/P2P_XLS),
blueprints, the config ID tool, and the separate scale-out, compare and diff tools (now one
`dcsc_compare`). The phase-numbered parity scripts and their suites were replaced by `scripts/parity`.

## Known limits

Scoped native limitations (storage connection graph after import, CFXML load factor reset, lock flag,
service Save HTTP 500) are listed in the README under "What it cannot do yet" and in
[website-actions.md](website-actions.md). Account saves and partner/bid pricing are untested
(anonymous access only). Complete website parity is not claimed.

Around the parts DCSC adds itself:

- A session saved before 2026-12-23 can still drop such parts once, on its first change.
- Removing such a part from a fresh copy of a server takes two calls. The first says it was not applied.
- Launching a preconfigured model as custom (`lfo-as-cto`) discards the launch record. DCSC returned an empty one for
  the model checked.
