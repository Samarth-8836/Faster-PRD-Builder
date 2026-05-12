# Chapter 13 — Per-item review (M14)

Last touched: 2026-05-12 (M14.6).

The M8-M13 framework runs each step as a single LLM call (or a fanout
that finishes silently and renders one wall of output). M14 keeps that
machinery but adds a parallel mode: a fanout substep can pause **between
items**, surface what it just produced via SSE, accept per-item approves
or per-item iterations, pre-generate the next items in the background,
and use an LLM analyzer to figure out which existing items a user
iteration actually affects.

This chapter is the single source of truth for that mechanism. It
references the previous chapters in passing — read 02 (pipeline
framework) and 06 (session manager) first if you haven't.

All paths under `src/lib/`, `src/components/`, `src/stores/`,
`src/hooks/`, and `src/app/api/`.

## §13.1 Why it exists

Pre-M14 the user typed a prompt and then waited silently for an entire
step to finish before seeing anything. For workflow_detail that was
~30s for a wall of markdown; for wireframeHtml.screens it was ~2-3min
for a full clickable site. The user had no chance to course-correct,
no early visual feedback, and iteration meant blowing away a whole
step's output.

M14's goals (set by the user in the M14 plan, see
`C:\Users\samarth\.claude\plans\enumerated-exploring-moonbeam.md`):

- Stream items one at a time as they finish.
- Render them as **visuals** (mermaid for workflows, HTML iframes for
  screens) instead of text walls.
- Let the user approve / iterate on each item without disturbing the
  others.
- Pre-generate ahead while the user reads.
- When the user iterates, use an LLM to figure out exactly which items
  need regeneration — don't trash the whole step.

The Project Contract artifact (Phase 1) is untouched. The final
clickable wireframe artifact is untouched (still renders once after all
per-screen approves). Only the two fanout substeps in the PRD pipeline
(`workflow.detail` and `wireframeHtml.screens`) opt into per-item
review. Other pipelines and other steps are unaffected.

## §13.2 Mental model — two-tier approve

The pipeline still has step-level review gates (`gate: "review"` →
lifecycle `review:<stepId>`). What M14 adds is a **second tier inside a
single step**: per-item micro-gates that fire between fanout items
*before* the step's outer gate fires. The outer gate still fires once
at the end, after the fanout has fully reduced into its produced slot.

Example, PRD's wireframe step:

```
runStep(wireframeHtml)
  ├─ substep "shell"        (single)     completes inline
  ├─ substep "screens"      (fanout)
  │   ├─ generate screen 1
  │   │   └─ ⏸ PAUSE → lifecycle = review:item(stepId=wireframeHtml, subStepId="screens", itemId="home")
  │   │       user clicks "Mark reviewed → next"
  │   ├─ generate screen 2  ← lookahead may already have this
  │   │   └─ ⏸ PAUSE → review:item(itemId="cart")
  │   │       ...
  │   ├─ ... screens 3..N each pause ...
  │   └─ reduce() → wireframeHtml fileset map
  └─ compose reduce → SlotPayload(fileset)
     wireframeFiles slot persisted
     lifecycle = review:wireframeHtml      ← outer gate fires (M12.1 cascade machinery preserved)
```

The outer `review:<stepId>` gate is still where M12.1's per-step
cascade-preview / drift / chat lives — the per-item gates are
**inside** it. M12.1 is not affected by M14.

## §13.3 Lifecycle — the `review:item` variant

File: `src/lib/pipeline/state.ts`.

```ts
type SessionLifecycle =
  | ...
  | {
      kind: "review:item";
      stepId: StepId;
      subStepId?: string;     // undefined for bare fanout steps
      itemId: string;
      itemIndex: number;      // 0-based; for "3 of 5" UI
      total: number;
    };
```

`describe(state)` renders this as `"Review item 3/5 (cart) of
wireframeHtml"` (used by the chat-panel placeholder and progress
strip).

### Transition rules (`canTransition`)

Allowed transitions involving `review:item`:

| From | To | When |
|---|---|---|
| `running:X` | `review:item{stepId=X, ...}` | Fanout substep with `itemReview: true` paused on an item |
| `review:item{stepId=X}` | `review:item{stepId=X}` | Approve current item, runner resumes and pauses on the next |
| `review:item` | `running` | Last item approved, fanout reduces, engine arbitrates the next step |
| `review:item` | `review` | Last item approved AND outer step's `gate=review` fires (the common case) |
| `review:item` | `complete` | Last step in the pipeline finishes its fanout |
| `review:item` | `phase1` | User clicks Roll back |

Rollback is always allowed (the universal escape hatch — see chapter
06 §6.7). All other transitions are arbitrated by the engine + manager;
the state machine just rejects nonsense.

## §13.4 Runner extensions

File: `src/lib/pipeline/types.ts`.

`FanoutRunner` and `ComposeFanoutSubstep` each gain two optional flags:

```ts
interface FanoutRunner {
  // ... existing fields ...

  /** Pause after each item, emit slot_item_ready, yield to the engine.
   *  Default: false (existing all-or-nothing semantics). */
  itemReview?: boolean;

  /** How many items to draft in the background while paused on the
   *  current one. Default: 0 (synchronous one-at-a-time). M14.5
   *  wires; M14.1 ignores. */
  lookahead?: number;
}
```

`ComposeFanoutSubstep` has the same two fields with identical
semantics. The PRD config sets both `itemReview: true, lookahead: 1`
on `workflow.detail` and `wireframeHtml.screens`. Other pipelines and
other substeps leave them undefined → existing behavior.

When `itemReview` is **false** (or absent), the runner reduces the
whole fanout into a slot payload and the engine moves on. Identical to
pre-M14 behavior. The framework is opt-in at the substep level — non-
itemReview substeps in the same compose runner are unaffected.

### Runner implementation

File: `src/lib/pipeline/runners/fanout.ts` (and `compose.ts` for the
substep variant). Each item runs through:

1. `substep.buildUserMessage(ctx, sub, item, idx)` builds the prompt.
2. `execute(...)` makes the LLM call.
3. `substep.parser(text)` parses to a value.
4. `partialResults[itemId] = parsed`.
5. If `itemReview`: return `{ kind: "paused", itemId, itemIndex,
   total, partialResults, generationOrder, priorSubResults? }` — the
   loop exits at this item without calling `reduce()`.
6. If not: continue to the next item until the loop finishes, then
   call `reduce()`.

On resume, the runner is re-entered with `ctx.priorResults =
partialResults` and `ctx.subResults = priorSubResults` — both threaded
back from the persisted `Session.itemReviewState`. The loop starts at
index 0 and skips items already in `priorResults`, so it picks up at
the next unreviewed/unreached item. The first not-yet-in-priorResults
item is generated, the partial is added, and the runner pauses again.

`runOneComposeFanoutItem` is also exported by `runners/compose.ts`. It
generates **one** item's parsed value given the same context the loop
would build — used by the lookahead store (§13.9) to pre-compute
items in the background.

## §13.5 Engine bridge — `RunStepResult`

File: `src/lib/pipeline/engine.ts`.

The engine's `runStep` now returns a discriminated union instead of
just `Record<DocSlotId, SlotPayload>`:

```ts
export type RunStepResult =
  | { kind: "completed"; outputs: Record<DocSlotId, SlotPayload> }
  | {
      kind: "paused";
      stepId: StepId;
      subStepId?: string;
      itemId: string;
      itemIndex: number;
      total: number;
      partialResults: Record<string, unknown>;
      generationOrder: string[];
      priorSubResults?: Record<string, unknown>;
    };
```

The engine forwards the paused state up unchanged; it doesn't persist
anything or emit SSE — that's the caller's job (manager / stage
runner). This separation keeps the engine pure and testable.

`RunStepArgs` also gained `subResults?: Record<string, unknown>` for
resuming a compose runner mid-substep — the compose loop reads
`ctx.subResults`, skips any substep whose id is already in the map,
and re-enters at the first missing substep with `priorResults` set
from the paused substep's `partialResults`.

## §13.6 Storage — `Session.itemReviewState`

File: `src/lib/storage/types.ts`.

```ts
interface Session {
  // ... existing fields ...

  /** stepId -> per-step item review state, populated whenever a
   *  fanout substep with itemReview is paused. Cleared when the
   *  step finalizes (outer gate approved → slot reduces). */
  itemReviewState?: Record<string, ItemReviewState>;
}

interface ItemReviewState {
  reviewed: Record<string /* itemId */, boolean>;
  needsReReview: Record<string, boolean>;      // M14.6
  generationOrder: string[];
  partialResults: Record<string, unknown>;
  pausedSubStepId?: string;
  priorSubResults?: Record<string, unknown>;
}
```

### Lifecycle

- **Created** by `persistAndEmitPause` (`session-manager/item-review.ts`)
  the first time a step pauses. `generationOrder` starts with one item
  ("the one we just produced"), `partialResults` carries its parsed
  value.
- **Updated** on each subsequent pause — `generationOrder` and
  `partialResults` accumulate; `reviewed[itemId]` flips true on each
  per-item approve.
- **Updated** by lookahead harvest (§13.9) — newly-computed background
  items merged into `partialResults` and `generationOrder`.
- **Updated** by the M14.6 impact analyzer (§13.10) — affected items
  cleared from `partialResults`, flagged in `needsReReview`, removed
  from `reviewed`.
- **Cleared** when the step's outer review gate is approved. The stage
  runner calls `setItemReviewState(sessionId, stepId, null)` after
  persisting the reduced slot payload.

### New storage method

`IStorage.setItemReviewState(id, stepId, state | null)`. `null` clears
the entry (used at step finalize and on rollback). Implementation in
`file-storage.ts` uses null-clear semantics (delete the key, save).

### Default-on-read

Sessions written before M14 have no `itemReviewState` field. The
storage layer doesn't migrate — the field stays `undefined` for those
sessions, and code reads it with `session.itemReviewState?.[stepId]`.
Once a M14 step runs, the field is populated.

`SuspendedSnapshot` does NOT carry `itemReviewState`. Rolling back from
mid-`review:item` discards the partial fanout work — the user is
editing the contract; the per-item context is invalidated. On restore
the user re-walks from `initialStep` via `approve()`, regenerating each
step. (See chapter 06 §6.8 — the "always land at initialStep" rule
already covered this; M14 just inherits the behavior.)

## §13.7 SSE additions — three new events

File: `src/lib/streaming/types.ts`. Added to the `StreamEvent` union:

| Event | Emitted by | When |
|---|---|---|
| `slot_item_ready` | `persistAndEmitPause` (and `harvestAndEmitLookahead`) | A fanout item finished. Carries `{ slotId, stepId, subStepId?, itemId, itemIndex, total, payload }`. The client adds a bottom tab and renders the body. |
| `slot_item_progress` | (reserved; emitted by `slot_item_progress` event in `runFanout`/`runOneComposeFanoutItem` once we wire per-item LLM-call lifecycle through fanout's onProgress callback) | Status updates for an in-flight item (`queued` / `started` / `completed` / `failed`). Drives the ⏳ badge. |
| `slot_item_marked` | `handleItemApprove` (status: `reviewed`); `handlePhase2ReviewItemChat` (status: `updated` for impact-analyzer-affected items) | Server tells the client to flip a tab's badge. |

The existing `slot` event still fires after the step finalizes — at
that point the client clears its `itemReviewState[step.id]` mirror via
`useSSE`'s dispatch logic (since the slot is now the canonical
artifact and the per-item view becomes redundant).

### Ordering guarantee

The server always emits in this order around a per-item pause:

1. `slot_item_ready` (the just-finished item)
2. `state` (lifecycle → `review:item`)

And on a per-item approve resume:

1. (zero or more `slot_item_ready` from lookahead harvest)
2. `slot_item_marked(reviewed)` for the just-approved item
3. The next pause's `slot_item_ready` + `state` (or, if last item,
   `slot` for the reduced slot + outer `state` for review/complete)

Clients can rely on this ordering — the document store mutates
synchronously per event.

## §13.8 Manager — item approve + per-item review chat

File: `src/lib/session-manager/manager.ts`. Two new entry points
plumbed through the existing `handleMessage` / `approve` dispatchers:

### `handleItemApprove(session, state, sse, signal, itemId?)`

Called from `approve()` when `state.kind === "review:item"`. Flow:

1. Mark `state.itemId` reviewed in `itemReviewState[stepId]`.
2. Emit `slot_item_marked(reviewed)`.
3. **Harvest lookahead** via `harvestAndEmitLookahead` (§13.9) —
   merges any background-computed items into `partialResults`, emits
   `slot_item_ready` for each.
4. Re-dispatch the same step's stage runner. The stage rebuilds
   `priorResults` from the persisted `itemReviewState.partialResults`
   and calls `engine.runStep`. The runner skips already-done items
   and either pauses on the next, or — if all items are now in
   `priorResults` — runs `reduce()`, the step finalizes, slot
   persists, outer gate fires (`review:<stepId>`), and the step's
   `itemReviewState` is cleared.

The `itemId` body param on `/api/approve` is informational — the
manager always uses `state.itemId` from the lifecycle. A mismatch
logs a warning but doesn't error.

### `handlePhase2ReviewItemChat(session, state, message, sse, signal)`

The chat-message handler for `review:item`. Routed from the new
`case "review:item":` in `handleMessage`. Flow:

1. **Classify** via `runPhase2Conversation` (existing M12.1 op).
   `mode === "question"` → answer, append to chat, done.
2. **Drift check**. DRIFT / FLAG → banner only, no further action.
3. **Cross-step check**. If `classification.firstImpactStepId !==
   state.stepId`, the user wants to change a different step. Fall
   back to the existing M12.1 `runPhase2Conversation` cascade-preview
   path — `engine.previewCascade`, `setPendingPreview`, emit
   `cascade_preview`. User then confirms / cancels through the
   existing banner; per-item state for the current step gets wiped
   by the cascade (cleared via `setItemReviewState(stepId, null)`).
4. **Same-step path** (the M14.6 new code). Build
   `ItemSummary[]` for every item in `itemReviewState[stepId]`
   (`status: "generated"` if in `partialResults`, else `"pending"`).
   Call `runItemImpactAnalysis` (§13.10). The analyzer returns
   `{ affected, unaffected, reasons }`.
5. **Append change to chat + changeLog**. The user's prompt is
   already in chat (handleMessage appended it pre-routing);
   `appendChangeLog` adds the change record with
   `firstImpactStepId = state.stepId`,
   `firstImpactItemId = state.itemId`.
6. **Abort in-flight lookaheads** for this step.
7. **Clear affected items** from `partialResults`. Set
   `needsReReview[itemId] = true`. Clear `reviewed[itemId]`.
   Persist the updated `itemReviewState`.
8. **Emit `slot_item_marked(updated)`** for each affected item — the
   client flips their tab badges to ⚠.
9. **Re-dispatch** the stage. The fanout sees affected items missing
   from `priorResults`, regenerates them in generation order
   (skipping unaffected items that ARE in priorResults), pauses on
   the first regen.

The `progress` SSE event carries the analyzer's verdict
(`"Regenerating 2 affected items: home, cart. Unaffected items
retained."`) so the chat panel shows a transparent record without
needing a separate UI surface.

## §13.9 Lookahead store — background pre-generation

File: `src/lib/session-manager/lookahead-store.ts`.

```ts
const store = new Map<sessionId, Map<itemKey, PendingTask>>();
```

Where `itemKey = "${stepId}::${subStepId ?? ''}::${itemId}"` and
`PendingTask = { abortController, promise, itemId, stepId, subStepId?,
status, result?, error? }`.

Four operations:

- `kick({ sessionId, stepId, subStepId?, itemId, factory })` — start a
  background task. `factory(signal)` is the work — the lookahead
  caller (`kickLookaheadAfterPause` in `item-review.ts`) hands in
  `runOneComposeFanoutItem` with a pre-built `StepContext`. If a task
  for the same item is already running or completed, it's a no-op.
- `take({ sessionId, stepId, subStepId?, itemId })` — remove and
  return one completed result; returns `null` for anything-not-done.
- `takeAllForStep({ sessionId, stepId })` — drain every completed
  result for a step. Used by `harvestAndEmitLookahead`.
- `abortAll(sessionId)` / `abortForStep(sessionId, stepId)` — cancel
  in-flight tasks via their AbortController.

### When tasks are kicked

`kickLookaheadAfterPause` runs after every `persistAndEmitPause`. It
reads `substep.lookahead ?? 0` and kicks that many subsequent items
(skipping any already in `partialResults`).

### When tasks are harvested

`harvestAndEmitLookahead` runs at the start of every
`handleItemApprove`. It drains completed tasks, persists them into
`itemReviewState.partialResults`, and emits `slot_item_ready` for each
so the client adds the new items to its bottom-tab strip.

### When tasks are aborted

- **Rollback** (`rollbackToPhase1`) — every in-flight task aborts.
- **Iteration during review:item** (`handlePhase2ReviewItemChat`) — same.
- **Iteration at outer review or complete** (existing
  `handlePhase2ReviewChat`) — also aborts for safety, even though
  there shouldn't be tasks alive in those states.

### Correctness vs. performance

Lookahead is **a latency optimization, never a correctness
mechanism**. A server restart, a transient LLM error, or an
abort-and-resume cycle just means the next approve re-generates the
item. The user pays the wait but the result is identical. There's no
hidden persistence — the store lives in process memory only.

### Concurrency knob

The substep's `concurrency` field still controls in-flight LLM-call
count during the *foreground* fanout walk. `lookahead` is independent
of that — currently the lookahead store will kick up to `lookahead`
tasks per pause, on top of any concurrent in-flight foreground work.
For the PRD pipeline both fanouts use `concurrency: 1` and
`lookahead: 1`, so at most one background task is ever running, and
it doesn't conflict with the user-driven LLM call.

## §13.10 Impact analyzer — surgical regen

Files:
- `src/lib/operations/op-2-11-item-impact.ts` — the op wrapper.
- `src/lib/prompts/phase2.item_impact.ts` — the system prompt + 1
  worked few-shot example (cart sidebar).
- `src/lib/parsers/item-impact.ts` — strict JSON parser that
  validates exhaustive coverage of input itemIds.

### What it decides

Given the user's change description + the locked Project Contract +
the list of currently-known items (id + status + 1-line summary), the
analyzer returns:

```ts
{
  affected: string[];     // items that need regeneration
  unaffected: string[];   // items that keep their reviewed status
  reasons: Record<string, string>;
}
```

Every input itemId must appear in exactly one list — the parser fails
otherwise, and the executor's `correctiveHint` re-asks the model with
a "make sure every id is classified" hint. Two attempts max
(`maxAttempts: 2`); the model role is **fast** (latency-sensitive,
short structured output benefits more from speed than capability).

### Prompt posture

Conservative-by-default: "only flag items where you can articulate
the dependency in one sentence." This biases toward false negatives
(missing an affected item, requiring the user to re-iterate) over
false positives (regenerating items unnecessarily and forcing extra
clicks). The few-shot library currently has one example (cart sidebar
change affecting cart only); refine as drift scenarios accumulate.

### What it doesn't do

- **Cross-step impact.** The analyzer only classifies items within
  the currently-paused step. If the user's change crosses steps, the
  manager falls back to the existing M12.1 `previewCascade` path
  (a step-level rewind).
- **Per-item context patches.** The plan considered threading a
  per-item `itemContextPatch: Record<itemId, string>` into the runner.
  Not implemented. Affected items regen with the same `<change_history>`
  every other item sees — the change-log entry was just appended, so
  the LLM sees it via `ctx.changeHistory` and applies the change as
  needed. This works because step prompts already treat
  `<change_history>` as a binding requirement.

### Soft-fail

If the analyzer's LLM call fails after retries: `progress(phase2.
item_impact, failed)` fires with a note, no `itemReviewState` changes,
no changeLog entry. The user can rephrase or retry.

## §13.11 Cross-step UI routing — `ui.perItemSlots`

The lifecycle state for per-item review carries `stepId`, but the
**bottom-tab panel** that renders the per-item items may belong to a
different top-tab. The PRD pipeline uses this:

```ts
ui: {
  perItemSlots: {
    [SLOT_WORKFLOW_MAP]: {
      sourceStepId: STEP_WORKFLOW,
      sourceSubStepId: "detail",
      renderer: "mermaid",
      itemTitleFromPayload: (payload, itemId) =>
        // workflow ids are "detail:<idx>:<name>" — strip the prefix
        itemId.replace(/^detail:\d+:/, "")
    },
    [SLOT_SCREEN_INVENTORY]: {
      sourceStepId: STEP_WIREFRAME_HTML,
      sourceSubStepId: "screens",
      renderer: "iframe",
      itemTitleFromPayload: (_payload, itemId) => itemId,
    },
  },
}
```

Reading this:

- The **Workflow Map** top-tab (`SLOT_WORKFLOW_MAP`) gets a bottom
  panel sourced from `workflow.detail`'s fanout. When lifecycle is
  `review:item{stepId=workflow, subStepId=detail, ...}`, the user
  sees the panel under the Workflows top-tab. Renderer: mermaid.
- The **Screens** top-tab (`SLOT_SCREEN_INVENTORY`) gets a bottom
  panel sourced from `wireframeHtml.screens`'s fanout. When lifecycle
  is `review:item{stepId=wireframeHtml, subStepId=screens, ...}`, the
  user sees the panel under the Screens top-tab — NOT the Wireframe
  top-tab. The Wireframe top-tab stays reserved for the final
  clickable site.

`DocumentPanel.tsx` reads this map to decide whether to split the
right pane vertically (top 50% = slot content, bottom 50% =
`PerItemTabPanel`). When the active top-tab is not in `perItemSlots`,
the right pane renders full-height (Contract, Wireframe).

`PerItemTabPanel.tsx` reads `pipeline.ui.perItemSlots[activeTab]` to
find its source step + renderer.

The mapping is fully data-driven — adding a new per-item visualization
is just one entry in this map (assuming the source step's fanout has
`itemReview: true`).

## §13.12 Client UI

### `src/components/PerItemTabPanel.tsx`

Bottom-50% renderer. Reads:
- `useDocumentStore.itemReviewState[sourceStepIdStr]` for the items.
- `useDocumentStore.selectedItem[sourceStepIdStr]` for which tab is active.
- `useSessionStore.current.state` to know if the user is paused
  on the currently-selected item (the "Mark reviewed → next" button
  is only enabled when paused-here OR when the item is in
  `needsReReview`).

Renders three flavors via `renderBody`:
- `renderer: "markdown"` → `<Markdown>` wrapper.
- `renderer: "mermaid"` → `<Mermaid chart={payload.mermaid}>` (lazy
  load — see §13.12 Mermaid below).
- `renderer: "iframe"` → `<iframe sandbox="allow-scripts"
  src="/api/wireframe/<sessionId>/<itemId>.html?v=<itemVersion>" />`.

The iframe key is `${itemId}:${itemVersion}` so React tears down and
remounts the iframe on every regeneration — guarantees a fresh fetch
(no cached `<iframe>` content). `itemVersion` lives in the client
mirror (§13.13) and increments on every `addItemReady` call.

### `src/components/ItemStatusBadge.tsx`

A small badge: ⏳ (generating) / ○ (queued) / ● (needs review) / ✓
(reviewed) / ⚠ (updated since review) / ✗ (failed). Two variants:
compact (just the symbol) and labeled (symbol + word). Used in the
bottom-tab strip and could be used in the PhaseIndicator chip strip
for future use.

### `src/components/Mermaid.tsx`

Lazy-loaded mermaid renderer. Wraps `mermaid` (npm dep, ~600KB
minified). Renders the chart on a ref'd `<div>` after `mermaid.init`
returns. Caches initialization (`mermaid.initialize` is idempotent
but expensive). Error fallback: shows the raw chart text in a `<pre>`.
Theme is hand-tuned to match the neutral-900 backdrop.

The dynamic `import("mermaid")` happens inside a `useEffect` so the
~600KB chunk only downloads when a workflow tab actually opens. If
the user only ever reviews Phase 1 + screens, mermaid never loads.

### `src/components/Markdown.tsx`

Already wraps `react-markdown` + `remark-gfm`. M14.3 added a `code`
component handler that detects `language-mermaid` and renders
`<Mermaid>` inline. This makes mermaid blocks inside arbitrary
markdown content render as diagrams — used by the workflow_detail
parser which extracts the mermaid block and surfaces it both
standalone (under `payload.mermaid`) and embedded in the workflow's
markdown content.

### `src/components/DocumentPanel.tsx`

Extended to split the right pane when `pipeline.ui.perItemSlots[
activeTab]` is set AND the source step has a non-empty
`itemReviewState`. Top half = existing slot view; bottom half =
`<PerItemTabPanel activeTab={activeTab} />`. The split is opt-in per
top-tab — no perItemSlots config means full-height (existing behavior
preserved for Contract / Wireframe / other pipelines).

The step Approve button is also gated by `allItemsReviewed` — if
`itemReviewState[stepId]` has any item with `!reviewed[itemId]` OR
`needsReReview[itemId]`, the step-level approve button is disabled.
This prevents the user from accidentally skipping past items the
impact analyzer changed under the hood.

### `src/components/PhaseIndicator.tsx`

Handles `review:item` state and shows an "X/N reviewed" suffix on the
active step's chip (e.g., `Workflows (2/5 reviewed)`).

### `src/components/ChatPanel.tsx`

- `inItemReview` flag added; `canRollback` now includes
  `review:item`.
- New placeholder for `review:item`: "Ask about this item or request
  a change. Affected items will be flagged and regenerated."
- The textarea/Send button were already enabled in any `review`
  state, so chat just works.

### `src/stores/document.ts`

The Zustand store gained two new top-level fields:

```ts
itemReviewState: Record<stepId, ItemReviewClient>;
selectedItem: Record<stepId, itemId>;
```

`ItemReviewClient` extends the server `ItemReviewState` with two
client-only maps:

- `itemStatus: Record<itemId, "queued" | "started" | "completed" |
  "failed">` — ephemeral, driven by `slot_item_progress` events.
- `itemVersion: Record<itemId, number>` — cache-buster for iframe
  renderers. Increments on every `addItemReady`.

Actions: `setItemReviewForStep`, `addItemReady`, `setItemProgress`,
`markItemReviewed`, `markItemNeedsReReview`, `setSelectedItem`.

Exported helper `badgeStateFor(client, itemId): ItemBadgeState`
derives the UI badge from the combined state (ephemeral status +
server flags + payload presence).

### `src/hooks/useSSE.ts`

Three new handler branches in the `dispatch` switch:

| Event | Effect |
|---|---|
| `slot_item_ready` | `addItemReady(stepId, itemId, payload, subStepId)` — also calls `tabSlotForReviewItem(stepId, pipeline)` to compute the right top-tab and switches `activeTab` to it (cross-step UI routing). |
| `slot_item_progress` | `setItemProgress(stepId, itemId, status)` |
| `slot_item_marked` | `status==="reviewed"` → `markItemReviewed`. `status==="needs_re_review"` or `"updated"` → `markItemNeedsReReview`. |

`loadSession` hydrates `itemReviewState` from the server response —
each persisted `ItemReviewState` becomes an `ItemReviewClient` with
`itemStatus: {}` and `itemVersion` defaulted to `1` for every item
already in `partialResults`. This recovers from a reload mid-review.

The `slot` event handler also clears
`itemReviewState[step.id]` when the step's `produces[0]` finalizes —
at that point the per-item view is redundant.

`approve(sessionId, opts?: { itemId? })` — the existing approve wrapper
gained an optional itemId. Posted as the body's `itemId` field; the
server uses it informationally.

## §13.13 Wireframe partial-serving — `/api/wireframe/[sessionId]/[...path]`

File: `src/app/api/wireframe/[sessionId]/[...path]/route.ts`.

Pre-M14 this route served the final fileset from
`session.slots[wireframeFiles].files[path]`. M14.4 added two
additional resolution paths, used during the per-screen walk before
the wireframeHtml step finalizes:

1. **Final fileset** (existing). Serves
   `session.slots[wireframeFiles].files[path]` if present.
2. **Per-screen partial** (M14.4). For requests matching
   `/<screen-id>.html`, iterates `pipeline.ui.perItemSlots` for any
   `renderer: "iframe"` entry, reads
   `session.itemReviewState[cfg.sourceStepId].partialResults[screenId]`,
   serves it. Falls through to 404 if neither matches.
3. **data.js on the fly** (M14.4). For requests matching `data.js`,
   finds the first json-kind slot in the pipeline (PRD's
   `wireframeData`), reformats via `formatDataJs(slot.data)`, serves
   it. This lets per-screen iframes use the same `<script
   src="data.js">` they will use in the final fileset, populated by
   the wireframeData step that ran before the screens fanout.

Path traversal defense unchanged: `path` rejected if it contains `..`
or starts with `/`. The iframe runs `sandbox="allow-scripts"` (no
allow-same-origin) so cross-origin restrictions are inherent.

The fallback order means: once the step finalizes, the fileset slot
takes over and partials/data.js are no longer needed — the route's
behavior for completed sessions is unchanged from M14.3 and earlier.

## §13.14 What stays unchanged

Listing the things that did NOT change is the easiest way to
guarantee future readers don't accidentally rebuild what isn't broken:

- **Project Contract (Phase 1)**. Drift anchor, validate, edit flow.
  All Phase 1 ops (`op-1-*`) untouched.
- **Final wireframe artifact**. Once `wireframeHtml.screens` reduces,
  the step's outer gate (`review:wireframeHtml`) fires; the reduce
  builds the final fileset. WireframeViewer renders it under the
  Wireframe top-tab. Identical to pre-M14.
- **M12.1 step-level cascade preview**. Cross-step iteration during
  `review:item` falls back to `previewCascade` exactly as in M12.1.
  The pending-preview store + Confirm/Cancel banner are untouched.
- **M12.2 iteration-on-complete**. Chat at `complete` still routes
  through `handlePhase2ReviewChat`. No change.
- **M12.3 restore-from-suspended**. Always lands at
  `pipeline.initialStep`, walks forward. itemReviewState isn't in
  the snapshot; per-item context is rebuilt on demand as the user
  walks.
- **Research-report pipeline** (and any future pipeline that doesn't
  opt in). No itemReview on its substeps → no review:item lifecycle
  → no client-side splits. The chat panel's "review:item"
  placeholder is dead code for that pipeline.
- **Storage shape** (modulo the added optional `itemReviewState`
  field). `fileVersion: 2` not bumped — old sessions read with
  `itemReviewState: undefined` (defaulted on read).
- **`SuspendedSnapshot`**. itemReviewState is NOT snapshotted; rolling
  back from review:item discards per-item state.

## §13.15 Recipe — adding per-item review to a new step

If you've built a new pipeline (or are extending an existing one)
and want a step's fanout substep to use per-item review:

1. **Flip the substep flags** in your `PipelineConfig`:
   ```ts
   {
     id: "my_substep",
     kind: "fanout",
     itemReview: true,
     lookahead: 1,  // optional — set to 0 for synchronous one-at-a-time
     items: ...,
     itemId: ...,
     buildUserMessage: ...,
     parser: ...,
     reduce: ...,
   }
   ```

2. **Register the bottom-tab visualization** in `pipeline.ui.perItemSlots`:
   ```ts
   ui: {
     perItemSlots: {
       [SLOT_THAT_HOSTS_THE_BOTTOM_TAB]: {
         sourceStepId: stepId("the_step"),
         sourceSubStepId: "my_substep",       // omit for bare-fanout steps
         renderer: "markdown" | "mermaid" | "iframe",
         itemTitleFromPayload: (payload, itemId) => /* tab title */,
       },
     },
   },
   ```

3. **If renderer is `mermaid`**: your parser should populate a
   `mermaid: string` field on each item's parsed payload (e.g., extract
   the ```mermaid block from the LLM's response). `PerItemTabPanel`
   reads `payload.mermaid` directly. If the field is missing, the panel
   falls back to feeding the payload through `Markdown` so any embedded
   mermaid block still renders.

4. **If renderer is `iframe`**: the per-item payload must be an HTML
   string. Extend the wireframe route (`/api/wireframe/[sessionId]/
   [...path]/route.ts`) to find your slot via `perItemSlots` —
   actually, the current route already iterates `perItemSlots` looking
   for any `renderer: "iframe"` entry, so no code change needed as
   long as itemId matches `<screen-id>.html` format. If your itemIds
   need a different filename convention, adjust the regex on line ~72.

5. **No client code changes needed**. PerItemTabPanel, ItemStatusBadge,
   useSSE handlers all read pipeline config + SSE events; no
   per-pipeline hardcoding.

6. **Add a smoke test guide** at `docs/m<X>-manual-tests.md` — copy
   the template from `docs/m14.<n>-manual-tests.md` and adapt.

Things to NOT do:

- Don't store per-item state in a custom Session field — use
  `itemReviewState`. The server + client + storage already handle it.
- Don't emit your own SSE events for per-item progress — use
  `slot_item_ready` / `slot_item_progress` / `slot_item_marked`.
- Don't bypass the engine's pause/resume by adding a custom loop in
  the stage runner. The engine's `runStep` returns `RunStepResult`
  which the runner handles. If you find yourself wanting to do this,
  the engine's contract probably needs a new field — extend it
  generically, don't fork in the runner.

## §13.16 Known limitations

- **Per-item context patches** are not implemented. Affected items
  regen with the same context as everyone else plus the new
  changeLog entry. Works in practice but limits how surgical the
  regen prompt can be.
- **Bare fanout-step lookahead** is not wired. Currently only
  compose-fanout substeps support lookahead (`kickLookaheadAfterPause`
  bails early if `subStepId` is undefined). PRD's only itemReview
  usage is compose-fanout, so this hasn't been needed yet.
- **No cascade_preview banner for same-step iteration**. The change
  is auto-applied with the affected-list shown in the progress note.
  If users want a confirmation gate before regen, a future
  cascade_preview variant could carry the affected itemIds.
- **The impact analyzer relies on conservative classification.** False
  positives cost an extra LLM call + re-review click. False negatives
  leave the user with a stale item; they can re-iterate. Free-tier
  model accuracy varies; the few-shot library is one example. Refine
  as scenarios accumulate.
- **Lookahead is unpersisted**. Server restart mid-pause discards
  pre-computed work — the next approve regenerates from scratch.
  This is acceptable (perf optimization, not correctness) but means
  restart latency includes one full LLM call instead of zero.
- **No per-item failure UI**. If the impact analyzer or the regen
  call fails, the user sees a `progress(failed)` note in chat. No
  per-tab ✗ badge yet. Add via `slot_item_progress({status:
  "failed"})` once a recovery path is designed.
- **Step-level cascade rollback doesn't clear itemReviewState
  explicitly** — but it's covered because the cascade clears the
  step's slots, which sends `slot_cleared`, which (via useSSE)
  clears the matching `itemReviewState[stepId]` mirror in the
  document store. Server-side, the next `setItemReviewState` write
  overwrites whatever was there. Worth keeping in mind if you add
  a cascade dispatcher that bypasses `setSlot`/`clearSlot`.
