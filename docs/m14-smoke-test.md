# M14 Smoke Test — Comprehensive Manual Test Guide

End-to-end manual test of every M14 feature. Designed to walk you
through one full PRD session exercising every per-item-review behavior,
plus regression checks against unaffected paths. Each line is a
checkbox you can tick (or annotate with what you observed).

If you only want per-phase detail, see the individual M14.x guides:
`docs/m14.{1..6}-manual-tests.md`. This file is the single-sitting
"is M14 actually working?" sweep.

**Test environment.** Branch: `M14.6-smart-impact-analysis` (HEAD of
the M14 chain). Workspace: `D:\Code Projects\Claude-Agent-Workspace\
Faster-PRD-Builder`. Make sure `.env.local` has the API key for the
LLM provider you configured.

---

## §0 Setup & hard gates

Before clicking through UI, run the deterministic checks.

- [ ] `git -C "D:\Code Projects\Claude-Agent-Workspace\Faster-PRD-Builder" branch --show-current` returns `M14.6-smart-impact-analysis`.
- [ ] Working tree clean: `git status --short` returns nothing.
- [ ] `npm install` (only on first run after clone).
- [ ] `npm run typecheck` → exits 0.
- [ ] `npm run test:pipeline` → 40 passing, 0 failing.
- [ ] `npm run build` → completes without errors. Note any
      `mermaid` chunk size warning — expected (~600KB chunk created
      under `chunks/`).
- [ ] `npm run dev` starts on `http://localhost:3000` without errors.

Browser preparation:
- [ ] DevTools open, Console + Network tabs visible.
- [ ] Filter Network → EventStream so you can watch SSE events.
- [ ] Clear `data/sessions/` (or just create a fresh session) so
      you start from clean state.

---

## §1 Phase 1 (regression — should be unchanged)

Goal: confirm M14 didn't break Phase 1.

1. [ ] Open `http://localhost:3000`. Sidebar shows "+ New session" button.
2. [ ] Click "+ New session" → pipeline picker modal opens. PRD-Builder
       is selected by default.
3. [ ] Click Start → modal closes. Chat panel shows the PRD initial
       placeholder ("Type a one-line product idea…").
4. [ ] Type one of: "online grocery shop", "fitness booking app", or
       "team task tracker". Press Send.
5. [ ] First SSE round-trip starts. Verify in Network EventStream:
       - [ ] `meta` event with `pipelineId: "prd-builder.v1"`,
             `state: { kind: "phase1" }`.
       - [ ] `slot_delta` events stream the contract into the
             Project Contract top-tab (right pane).
       - [ ] `slot` event finalizes the contract.
       - [ ] `assistant_message` with the model's question/clarification.
       - [ ] `complete` event closes the stream.
6. [ ] Active top-tab in the right pane is **Project Contract**
       (no vertical split, full height).
7. [ ] Iterate Phase 1 once: type a refinement ("focus on local
       delivery only"). Confirm contract updates inline as `slot_delta`
       streams.
8. [ ] Click **Done** button (top-right of the document panel). SSE:
       - [ ] `progress(op-1-2, started)` → `progress(op-1-2, completed)`.
       - [ ] `validation_result { status: "PASS", issues: [],
             suggestions: [] }` (or fix issues if FAIL).
       - [ ] On PASS → `state` event transitions to
             `running:workflow` (next: Phase 2 workflow step starts).

---

## §2 Phase 2.1 — Workflows: per-item mermaid review (M14.1 + M14.2 + M14.3)

Goal: confirm the workflow step pauses per workflow, shows mermaid,
and the user walks through with Mark-reviewed.

After Phase 1 completes, the workflow step starts automatically.

### 2.1.a Workflow discovery (single-step, unchanged from M13)

1. [ ] SSE shows `progress(phase2.workflow_discovery, started)` →
       `slot` event for the workflow_discovery slot → `progress(...,
       completed)`.
2. [ ] The top-right document panel auto-switches to the **Workflows**
       top-tab. The top half of the panel shows the workflow inventory
       markdown (the list of workflows the model identified).

### 2.1.b Workflow detail fanout — per-item mermaid pause

The detail substep is configured with `itemReview: true, lookahead: 1`.

3. [ ] SSE shows `progress(phase2.workflow_detail, started)` and the
       first workflow's LLM call starts.
4. [ ] Bottom half of the **Workflows** tab appears: tab strip + body
       area + Mark-reviewed button row. (If you DON'T see a split,
       the perItemSlots config or DocumentPanel split logic regressed.)
5. [ ] First workflow tab appears with badge ⏳ Generating (or briefly
       ○ Queued).
6. [ ] When the first workflow's LLM call finishes, SSE emits:
       - [ ] `slot_item_ready` with `stepId="workflow"`,
             `subStepId="detail"`, `itemIndex=0`, a payload with a
             `mermaid` field.
       - [ ] `state` event transitions to `review:item{stepId=workflow,
             subStepId=detail, itemId=..., itemIndex=0, total=N}`.
7. [ ] Bottom body renders the workflow as a **Mermaid diagram** (not
       raw text). If you see a `<pre>` with raw mermaid syntax instead,
       Mermaid component error fallback is firing — open Console.
8. [ ] Tab badge for the first workflow flips from ⏳ to ● (Needs review).
9. [ ] The chat panel's placeholder reads "Ask about this item or
       request a change. Affected items will be flagged and regenerated."
10. [ ] PhaseIndicator chip strip shows "Workflows (0/N reviewed)" with
        Workflows highlighted as active.

### 2.1.c Walk through workflows with Mark-reviewed

11. [ ] Click **Mark reviewed → next** in the bottom-right of the
        per-item panel. SSE:
        - [ ] `slot_item_marked` with status `reviewed` for the
              just-approved workflow.
        - [ ] If lookahead worked, **one or more** `slot_item_ready`
              events fire immediately (harvested lookahead — see §6
              for verification). The next workflow's tab appears with
              ● badge.
        - [ ] `state` transitions to `review:item{...itemIndex=1}`.
        - [ ] Active bottom tab auto-selects the new item.
        - [ ] First tab's badge flips to ✓ Reviewed.
12. [ ] Walk through every workflow. After the last one is marked
        reviewed:
        - [ ] No more `slot_item_ready`; SSE proceeds to `progress(
              phase2.workflow_map, started)` (the reduce step).
        - [ ] `slot` event for `workflowMap` slot finalizes the
              top-half markdown.
        - [ ] `state` transitions to `review:workflow` (the outer
              step-level review gate).
        - [ ] Bottom panel disappears (no more per-item state for
              this step — the document store mirror cleared on the
              final `slot` event).
        - [ ] PhaseIndicator shows "Workflows" as ✓ complete /
              under review.
13. [ ] Step **Approve → Generate Screens** button at the top right
        becomes enabled. Click it.

---

## §3 Phase 2.2 — Screen inventory (regression)

Goal: this step is `gate: review` but the substep is NOT itemReview —
should behave as pre-M14.

1. [ ] SSE: `progress(phase2.screen_inventory, started)` →
       `slot_delta` events stream the screen inventory markdown.
2. [ ] When done: `slot` finalizes the `screenInventory` slot.
3. [ ] Active top-tab switches to **Screens**. **No bottom split** —
       the panel is full-height markdown.
4. [ ] `state` transitions to `review:screen`. Approve button updates.
5. [ ] Eyeball the screen list. Type one iteration if you want:
       "rename 'home' to 'landing'" — confirms drift COMPATIBLE +
       cascade preview banner appears, then Confirm regenerates.
       (This exercises the M12.1 step-level cascade path, not M14.)
6. [ ] Click **Approve → Generate Wireframe Data**. Auto-advances
       through `wireframeData` (gate=auto) → next step.

---

## §4 Phase 2.3 — Wireframe: per-screen iframe review (M14.4)

Goal: per-screen HTML mockups appear under the **Screens** top-tab's
bottom-50% panel (cross-step UI routing — the lifecycle is on
`wireframeHtml`, but the bottom panel surfaces under Screens).

1. [ ] After Approve from §3.6, SSE:
       - [ ] `progress(phase2.wireframe_data, started)` → `slot`
             event for `wireframeData` (json slot, no visible UI).
       - [ ] `progress(phase2.wireframe_shell, started)` → `slot`
             event for the shell substep result (no visible split yet).
       - [ ] `progress(phase2.wireframe_screens, started)` and the
             first screen's LLM call starts.
2. [ ] Active top-tab is **Screens** (NOT Wireframe).
3. [ ] Bottom half of the **Screens** tab appears with a tab strip.
       First screen tab shows badge ⏳ Generating.
4. [ ] When the first screen's HTML finishes:
       - [ ] `slot_item_ready` with `stepId="wireframeHtml"`,
             `subStepId="screens"`, payload is an HTML string.
       - [ ] `state` → `review:item{stepId=wireframeHtml,
             subStepId=screens, itemId=<screen-id>}`.
       - [ ] Bottom body renders an `<iframe sandbox="allow-scripts"
             src="/api/wireframe/<sessionId>/<screen-id>.html?v=1">`.
       - [ ] The iframe loads and shows the screen mockup (rendered
             HTML with styles + data populated from data.js).
5. [ ] DevTools Network: the iframe fetches `/api/wireframe/<sid>/
       <screen-id>.html` (200 OK, served from `itemReviewState.
       partialResults`). It also fetches `/api/wireframe/<sid>/
       data.js` (200 OK, served on-the-fly from `wireframeData` slot).
6. [ ] Walk through screens with **Mark reviewed → next**. Each
       click:
       - [ ] `slot_item_marked(reviewed)` for current screen.
       - [ ] Lookahead-harvested `slot_item_ready` may fire for one or
             more pre-computed screens.
       - [ ] Next screen's iframe loads. Badge ⏳ → ●.
       - [ ] PhaseIndicator counter increments: "Screens (X/N
             reviewed)".
7. [ ] After the last screen approved:
       - [ ] `progress(phase2.wireframe_html, completed)`.
       - [ ] `slot` event for `wireframeFiles` (the reduced fileset).
       - [ ] `state` transitions to `review:wireframeHtml` (outer
             step gate).
       - [ ] Active top-tab switches to **Wireframe** automatically.
       - [ ] **Wireframe** tab renders the full clickable site —
             single iframe at `/api/wireframe/<sid>/index.html?v=...`,
             with navigation between screens, all data populated.
             (This serves from `session.slots.wireframeFiles.files`
             now — partials path no longer used.)
8. [ ] Click **Approve → Mark Complete**. SSE → `state: { kind:
       "complete" }`. PipelineVersion chip = `v1`.

---

## §5 Export ZIP regression check

1. [ ] Click Export button. Browser downloads a ZIP.
2. [ ] Inspect the ZIP: contains `Project Contract.md`, `Workflow
       Map.md`, `Screen Inventory.md`, and a `wireframe/` folder with
       all HTML + data.js. Filename format `<title-slug>-<short-id>.zip`
       (no `-v` suffix since version=1).

---

## §6 Lookahead verification (M14.5)

Goal: confirm the next item is pre-computed during your review.

This is a timing test. Easiest method:

1. [ ] Start a fresh session (steps §1-§2.b). Pause on workflow #1.
2. [ ] Open DevTools Network → EventStream filtered.
3. [ ] **Wait at least 10 seconds** without clicking anything. (The
       background lookahead task should finish in this window.)
4. [ ] Click Mark reviewed → next.
5. [ ] **Within ~1 second** of the click, you should see:
       - [ ] `slot_item_marked(reviewed)` for workflow #1.
       - [ ] `slot_item_ready` for workflow #2 — this is the harvest.
             If lookahead is OFF (or broke), you'd see a fresh
             `progress` event and ~10-30s wait instead.
       - [ ] `state` event transitions instantly.
6. [ ] Sanity check by `console.warn` inspection — if the lookahead
       task failed silently, the warn would say "Lookahead failed for…"

To verify abort-on-rollback (§11 below), this gets re-checked there.

---

## §7 Iteration during review:item (M14.6 — the headline feature)

This is the new chat flow inside `review:item`. Four sub-cases.

### 7.a Iteration affects only the target item

1. [ ] Continue from §4 above: walk to `review:item` on
       wireframeHtml.screens with at least 3 screens generated and
       reviewed. Currently paused on, say, screen "task-detail".
2. [ ] In the chat panel, type: "Make the cart screen show a simpler
       order summary, just the total and a checkout button." Send.
3. [ ] SSE in order:
       - [ ] `chunk` events stream the classifier's intermediate.
       - [ ] `assistant_message` with the classifier's parsed result
             (mode=change, summary "Simplified cart…").
       - [ ] `drift` event with `classification: "COMPATIBLE"`.
       - [ ] `progress(phase2.item_impact, started)` →
             `progress(phase2.item_impact, completed)` with a note
             like "Regenerating 1 affected item: cart. Unaffected
             items retained."
       - [ ] `slot_item_marked` with status `updated` for the cart item.
             Cart's tab badge flips to ⚠.
       - [ ] `state` event → `review:item{itemId="cart"}` (the fanout
             paused on cart, since it was just cleared from
             partialResults).
       - [ ] `slot_item_progress(started)` for cart → eventually
             `slot_item_ready(cart)` with the new HTML payload.
       - [ ] Cart's iframe re-fetches (key changed: `cart:2` instead
             of `cart:1`) and shows the new simpler version.
4. [ ] Tabs for screens OTHER than cart still show ✓ Reviewed badges
       (the analyzer correctly classified them UNAFFECTED).
5. [ ] PhaseIndicator's X/N counter decremented by 1 (cart was
       reviewed, now needs re-review).
6. [ ] Click Mark reviewed on cart's tab → state moves back to the
       originally-paused screen (e.g., task-detail).
7. [ ] Step-level **Approve** button is disabled until cart is
       re-reviewed.

### 7.b Iteration affects target + earlier-reviewed items

1. [ ] Walk through screens. Reviewed: home, catalog, product-detail,
       cart. Currently paused on checkout.
2. [ ] Type: "Add a 'recently viewed' rail to both the home and
       product-detail screens." Send.
3. [ ] Analyzer should flag `home` AND `product-detail` AFFECTED.
4. [ ] SSE:
       - [ ] `progress(phase2.item_impact, completed)` note:
             "Regenerating 2 affected items: home, product-detail."
       - [ ] Two `slot_item_marked(updated)` events.
       - [ ] Fanout walks affected items in generation order:
             home first → `review:item:home` → user reviews →
             approve → product-detail → review → approve → fanout
             reaches checkout (still in priorResults from before —
             skipped) → fanout completes → wireframeFiles
             finalizes → step Approve appears.
5. [ ] Other screens (catalog, cart) retain ✓ Reviewed.

### 7.c Iteration affects a pending (not-yet-generated) item

1. [ ] Walk to review:item with 2 items generated, ≥3 still pending.
2. [ ] Type: "All checkout-related screens should use a sidebar for
       the order summary." Send.
3. [ ] Analyzer might flag pending items (e.g., checkout screen) as
       affected. Since they're pending (status: pending in the
       analyzer input), clearing has no effect on `partialResults`,
       but the change IS appended to changeLog.
4. [ ] When the user later walks to the affected pending screen, the
       LLM sees `<change_history>` and applies the sidebar — verify
       the rendered iframe reflects the sidebar layout.

### 7.d Unaffected items retain reviewed status

1. [ ] Walk to review:item with 5 screens reviewed.
2. [ ] Type a surgical change: "Fix the typo in screen 3's heading:
       'Welcom' → 'Welcome'."
3. [ ] Analyzer should flag only screen 3.
4. [ ] Screens 1, 2, 4, 5 retain ✓ badges. Step approve remains gated
       on screen 3 only.

---

## §8 Cross-step iteration falls back to cascade preview (M12.1 path)

Goal: confirm cross-step iteration uses the existing cascade preview
gate (NOT the impact analyzer).

1. [ ] From any `review:item` state on wireframeHtml.screens, type:
       "Add a new workflow for guest checkout." (This targets the
       workflow step, not the current step.)
2. [ ] SSE:
       - [ ] Classifier `assistant_message` with
             `firstImpactStepId="workflow"`.
       - [ ] `drift: COMPATIBLE`.
       - [ ] **NO** `progress(phase2.item_impact)` event — the
             cross-step path doesn't invoke the analyzer.
       - [ ] `cascade_preview` event with `firstImpactStepId =
             workflow`, affectedSlots = workflowMap + downstream.
3. [ ] Chat panel shows the cascade preview banner with Confirm /
       Cancel.
4. [ ] Click Cancel → banner dismisses, no state change, you stay in
       `review:item`.
5. [ ] Type again: same prompt. Click Confirm → standard cascade
       rewinds the workflow step and regenerates from there.

---

## §9 Drift and question modes during review:item

### 9.a DRIFT classification

1. [ ] From `review:item`, type: "Add a team-collaboration workflow."
       (No team persona in contract — should DRIFT.)
2. [ ] SSE:
       - [ ] Classifier returns mode=change.
       - [ ] `drift: classification="DRIFT", reason=..., scope=...`.
       - [ ] **NO** impact analyzer call. **NO** state change.
3. [ ] DriftBanner appears with the drift reason.
4. [ ] No `changeLog` entry, no chat record persisted for the change.
5. [ ] Rollback button is enabled (you can roll back from review:item).

### 9.b Question mode

1. [ ] From `review:item`, type: "Why does screen 3 have a back
       button but screen 4 doesn't?"
2. [ ] SSE:
       - [ ] Classifier returns mode=question with an answer.
       - [ ] `assistant_message` with the answer.
       - [ ] **NO** drift check, **NO** analyzer, **NO** item state
             changes.
3. [ ] Question and answer persist in chat history.

---

## §10 Step-approve gating on all-items-reviewed

Goal: confirm the outer step's Approve button stays disabled until
every item is ✓ Reviewed (NOT in ⚠ Updated, NOT in ● Needs review).

1. [ ] Walk to a state where all workflows are ✓ reviewed. Approve
       enabled.
2. [ ] Iterate to flag one workflow ⚠ Updated (e.g., "rename workflow
       2 to 'whatever'"). Verify Approve becomes disabled.
3. [ ] Click Mark reviewed on the ⚠ tab. Verify badge → ✓, Approve
       re-enables.

---

## §11 Rollback from review:item + lookahead abort

Goal: rollback works from `review:item`; background lookahead aborts.

1. [ ] Walk to review:item on wireframeHtml.screens, 2-3 screens
       reviewed.
2. [ ] **Wait 5 seconds** so a lookahead task is in flight (or
       completed in store).
3. [ ] Click **Roll back to Phase 1**. SSE:
       - [ ] `slot_cleared` events for every Phase 2 slot.
       - [ ] `state` → `phase1`.
       - [ ] No further `slot_item_ready` events fire (the lookahead
             task was aborted).
4. [ ] Right-pane shows the contract again (the drift anchor isn't
       cleared). Bottom panel is gone.
5. [ ] Chat shows a system note: "Rolled back to Phase 1…".

---

## §12 Restore on unchanged contract (suspended snapshot)

Goal: confirm M12.3's restore-on-unchanged behavior survived M14.

1. [ ] Continuing from §11 — you're at phase1, contract unchanged.
2. [ ] Click **Done** without editing the contract. SSE:
       - [ ] `validation_result: PASS`.
       - [ ] `slot` events restore all Phase 2 slots from the snapshot
             (workflowMap, screenInventory, wireframeData,
             wireframeFiles).
       - [ ] `state` → `review:workflow` (always lands at initialStep,
             per M12.3).
       - [ ] `assistant_message` system note about the restore.
3. [ ] **`itemReviewState` is NOT restored** (it's not in the
       snapshot). The bottom panel doesn't appear for the workflows
       tab because there's no per-item state.
4. [ ] Click Approve through each step. Each step is **skipped**
       (outputs already populated). You should NOT see the
       per-item walk on workflows or screens — `engine.runStep` finds
       them populated and skips. The session goes back to `complete`
       quickly.

---

## §13 Iteration after complete

Goal: M12.2 iteration-on-complete still works.

1. [ ] At `complete` state, type a change: "Add a settings page."
2. [ ] SSE: drift → cascade preview → Confirm → cascade runs.
3. [ ] Per the cascade, the wireframeHtml step rewinds and the
       per-screen walk fires (with the new settings screen added to
       the inventory upstream first).
4. [ ] After all approvals back to `complete`, `pipelineVersion`
       chip shows `v2`. Export filename includes `-v2`.

---

## §14 Other-pipeline regression (research-report)

Goal: confirm M14 didn't break pipelines without itemReview.

1. [ ] New session → pipeline picker → choose Research Report.
2. [ ] Type a topic. Press Send.
3. [ ] Phase 1 (brief): single-shot content, no per-item, no split.
4. [ ] Phase 2 outline → sections → finalize. The sections step is
       a fanout but has `itemReview` unset → behaves as pre-M14:
       full step content shows up after fanout reduces, no bottom
       tabs, no `slot_item_*` SSE events.
5. [ ] Chat placeholder for `review:item` is DEAD CODE for this
       pipeline — never fires.
6. [ ] Approve through to complete. Export ZIP works.

---

## §15 Bundle / network hygiene

1. [ ] On a fresh page load with no workflow tab opened yet:
       - DevTools Network → JS resources. **`mermaid`** chunk should
         NOT be in the initial bundle.
2. [ ] Open the Workflows top-tab for the first time. The Mermaid
       chunk loads on demand (look for a `mermaid*.js` or `chunk-
       <hash>.js` of ~600KB+).
3. [ ] Subsequent re-opens don't re-fetch (browser-cached).
4. [ ] No 4xx/5xx errors anywhere in the Network log during a clean
       walk through §1-§4.

---

## §16 Known issues / acceptable warnings

Things that are intentional, not regressions:

- [ ] `console.warn` may emit "Lookahead failed for …" if the LLM
      provider hiccupped during a background task. Acceptable — the
      foreground regens it on approve.
- [ ] `console.warn` may emit "Lookahead skipped: items() threw for
      …" if a substep's items() function fails on a degenerate input
      — acceptable, fallback is foreground generation.
- [ ] Mermaid component may briefly show "Loading diagram…" before
      the lazy chunk arrives on the very first workflow tab open.
- [ ] On Phase 1 rollback then `Done` with **changed** contract,
      `itemReviewState` is discarded along with the snapshot
      (expected; the change invalidates per-item context).

---

## §17 Result template

When you're done, fill in something like this and share back:

```
M14 Smoke Test — <date>
Branch: M14.6-smart-impact-analysis @ <short-sha>

§0 Setup       : PASS / FAIL: <notes>
§1 Phase 1     : PASS / FAIL: <notes>
§2 Workflows   : PASS / FAIL: <notes>
§3 Screens inv : PASS / FAIL: <notes>
§4 Wireframe   : PASS / FAIL: <notes>
§5 Export      : PASS / FAIL: <notes>
§6 Lookahead   : PASS / FAIL: <notes>
§7 Iteration   : 7a___ / 7b___ / 7c___ / 7d___
§8 Cross-step  : PASS / FAIL: <notes>
§9 Drift/Q     : 9a___ / 9b___
§10 Step gate  : PASS / FAIL: <notes>
§11 Rollback   : PASS / FAIL: <notes>
§12 Restore    : PASS / FAIL: <notes>
§13 Iter@compl : PASS / FAIL: <notes>
§14 Other pl.  : PASS / FAIL: <notes>
§15 Bundle     : PASS / FAIL: <notes>

Blockers (FAIL items that stop a release):
- ...

Polish bugs (FAIL items we can ship around):
- ...

Performance notes:
- Time to first workflow paint: <Xs>
- Time to first screen iframe paint: <Xs>
- Approve→next-iframe latency with lookahead warm: <ms>
- Approve→next-iframe latency without lookahead: <s>
```

---

## §18 Where to look when something fails

| Symptom | Suspect file / chapter |
|---|---|
| Bottom panel doesn't appear under Workflows or Screens | `pipeline.ui.perItemSlots` config in `prd-builder.ts`; chapter 13 §13.11 |
| `state: review:item` never fires | `runners/fanout.ts` or `runners/compose.ts` — itemReview branch; chapter 13 §13.4 |
| `slot_item_ready` fires but UI doesn't update | `useSSE.ts` `dispatch` handler; `stores/document.ts` `addItemReady`; chapter 13 §13.12 |
| Mermaid shows raw text, not diagram | `components/Mermaid.tsx` init failed; check Console for the error |
| Iframe blank or 404 | `/api/wireframe/[sessionId]/[...path]/route.ts` — verify the partial-serving fallback; chapter 13 §13.13 |
| Approve item doesn't advance | `manager.handleItemApprove` (manager.ts line ~1107); chapter 13 §13.8 |
| Impact analyzer regenerates everything | `phase2.item_impact` prompt is too aggressive — refine the few-shot library; chapter 13 §13.10 |
| Lookahead never fires | `kickLookaheadAfterPause` is called after every pause? Verify substep has `lookahead: 1` |
| Rollback leaves lookahead running | `abortLookaheads` called in `rollbackToPhase1`? Verify in `manager.ts` |
| `setItemReviewState(null)` not called at finalize | Stage runner missed it — check `workflow-stage.ts` / `wireframe-stage.ts` after slot persistence |
| Other pipeline (research-report) shows a bottom split | Check `pipeline.ui.perItemSlots` is undefined for that pipeline |

Chapter 13 is the bible for any M14-related question.

---

**Done.** If every section passes, M14 is ready to push.
