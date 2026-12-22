# Changelog

## [1.2.2] — 2026-12-22

### Fixed — cold-start over-window and one-shot partial compaction

- **Over-window forced compaction**: a route still in cold start (fewer than
  `foldMinSamples` real samples) used to stay conservative even when the
  predicted prompt already filled or exceeded the effective window
  (`used >= win`). It now attempts compaction immediately in that case; the
  audit `guard` row carries `forced: "over-window"`. A lane already judged
  `folded` (bili folding it) is never forced, and a cold-start route below its
  window keeps waiting for samples as before.
- **Iterative partial-prefix overflow recovery**: when whole-history
  summarization cannot fit the window, `compactPartialPrefix` used to compact a
  single earlier prefix and give up. It now loops — re-measuring the surface
  after every round, choosing the largest balanced prefix that still leaves
  room for the summary request, and calling `compactRegion` again — until the
  surface is back inside the window, no prefix fits, a round fails, the signal
  aborts, or `partialMaxRounds` (default 16) is reached. A retry is only
  returned when at least one round actually shrank the surface. Audit:
  `overflow-recovery` gains `rounds` / `shadowedTotal`; a failed round is
  `partial-compact-failed` with `round`.
- New config key `partialMaxRounds` (default 16, clamped 1–64).

### Tests

- Four regressions in `test/guard.test.mjs`: over-window cold-start is forced
  and audited; below-window cold-start stays conservative and a `folded` lane is
  never forced; overflow recovery on a 100k window over an 810k surface
  iterates several prefixes back inside the window with one balanced
  compaction bracket per round; a failing first prefix reports failure, lands
  no checkpoint and closes its brackets.
- 13 pure + 36 integration = 49 tests, all green.

## [1.2.1] — 2026-12-20

### Fixed — turn-safe settlement backstop

- The `session/event` backstop no longer starts compaction from an assistant
  usage settlement. A settlement for the final assistant message of a turn is
  emitted before the agent loop appends `step/end` and `turn/end`; the old
  `setTimeout(0)` compaction therefore ran while the turn was closing, and the
  native engine (which does not lock the turn) let `turn/end` land between
  `compaction/start` and `compaction/end`. On reload DSH rejected such a
  session with `SessionFormatError: turn/end crosses an open compaction`.
- Compaction now runs at the host-awaited `agent/turn-stopping` serial hook
  (the turn is still open; the loop waits for the hook before writing
  `turn/end`), or at the next `agent/pre-step`, using the settlement recorded
  by the `session/event` listener. The listener only records usage, invalidates
  stale learned caps and writes audit rows.
- A compaction that ran at `turn-stopping` drops the settlement it consumed, so
  the next pre-step cannot act on pre-compaction evidence. Failures in the
  hook are contained: the turn still closes and the bracket is closed with an
  error.
- `compacting`, `hasActiveCompaction` and the `already-compacting` gate are
  unchanged.

### Tests

- Added regressions that model the agent loop's real order (settlement →
  `step/end` → awaited `agent/turn-stopping` → `turn/end`) and validate the
  resulting log with DSH's own v4 validator (`restoreReleasedV4Artifact` +
  `KNOWN_SESSION_EVENT_TYPES`); the same events with `turn/end` moved inside
  the compaction bracket are rejected.
- 13 pure + 32 integration = 45 tests, all green.

## [1.2.0] — 2026-12-18

- First public release: auto-detecting compaction guard for DSH users with bili.
