# Chapter 14 — App workflow visualization

> Last touched: 2026-05-12 (M14.10b). This chapter is a visual companion
> to chapters 02 (pipeline framework), 06 (session manager), 07 (API/SSE)
> and 13 (per-item review). Read those for the underlying mechanics —
> this chapter just diagrams the flows so you can trace what happens
> when the user clicks a button.
>
> **Looking for a non-technical version?** [Chapter 15](15-app-workflow-plain-language.md)
> tells the same story in product/UX language ("the app", "the AI",
> "what you see when you click X") with technical asides pointing back
> here. Hand it to a new product person or use it when explaining the
> system to someone outside the team.

---

## 14.1 Lifecycle states a session can be in

The `SessionLifecycle` union (`src/lib/pipeline/state.ts`) drives every
gate decision in the system. Each box is one variant; arrows are state
transitions triggered by user actions or the engine.

```mermaid
stateDiagram-v2
    [*] --> phase1: first message (POST /api/chat)

    phase1 --> phase1: edit contract (chat)
    phase1 --> phase1_complete: Done + validate PASS
    phase1_complete --> phase1: contract edited

    phase1_complete --> running_workflow: auto-advance to phase2

    running_workflow --> review_item_workflow: pause-on-item (M14)
    review_item_workflow --> running_workflow: approve item N
    review_item_workflow --> running_workflow: chat→impact analyzer→regen
    running_workflow --> review_workflow: all items reviewed

    review_workflow --> running_screen: approve step
    running_screen --> running_wireframeData: gate=auto (M14.9b)

    running_wireframeData --> running_wireframeHtml: auto
    running_wireframeHtml --> review_item_wireframeHtml: pause-on-screen
    review_item_wireframeHtml --> running_wireframeHtml: approve screen
    running_wireframeHtml --> review_wireframeHtml: all screens reviewed

    review_wireframeHtml --> complete: approve step
    complete --> running_workflow: iteration

    review_workflow --> phase1: rollback
    review_wireframeHtml --> phase1: rollback
    complete --> phase1: rollback

    complete --> [*]
```

Key:
- **phase1 / phase1_complete** — user is drafting the Project Contract
- **running:&lt;stepId&gt;** — the engine is mid-flight on that step (no UI input accepted)
- **review:&lt;stepId&gt;** — step finished; user can approve, iterate via chat, or rollback
- **review:item:&lt;stepId&gt;:&lt;itemId&gt;** — fanout substep paused on an unreviewed item (the M14 per-item gate)
- **complete** — pipeline locked; iteration bumps `pipelineVersion`

---

## 14.2 End-to-end sequence for a typical session

PRD pipeline, from first message to a clickable wireframe.

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant UI as Browser UI
    participant API as Next.js API route
    participant M as SessionManager
    participant Stg as Stage runner
    participant E as PipelineEngine
    participant LLM as LLM provider
    participant FS as File storage

    U->>UI: Type "I want a to-do app"
    UI->>API: POST /api/chat (no sessionId)
    API->>M: startSession
    M->>FS: createSession
    M->>LLM: op-1-0 draft contract (streamed)
    LLM-->>UI: SSE slot_delta tokens (live preview)
    M->>FS: setSlot projectContract
    M-->>UI: SSE slot, complete
    UI-->>U: Contract appears in top panel

    U->>UI: Click Done
    UI->>API: POST /api/phase/complete
    API->>M: completePhase1
    M->>LLM: op-1-2 validate (PASS / FAIL)
    Note over M: PASS → phase1_complete → running:workflow
    M->>Stg: runWorkflowStage

    Stg->>E: runStep(workflow) - compose
    E->>LLM: discovery substep
    LLM-->>E: workflow stubs (4 items)
    E->>LLM: detail item 1 (workflow_detail)
    LLM-->>E: workflow 1 + mermaid block
    E-->>Stg: paused at review:item
    Stg->>FS: setItemReviewState
    Stg-->>UI: SSE slot_item_ready, state(review:item), complete
    Note over Stg,E: Background: kick lookahead item 2

    UI-->>U: First workflow appears in bottom tab
```

The walk through workflows continues item-by-item. After the last
workflow is approved, the engine reduces the fanout into the final
`workflowMap` slot and transitions to `review:workflow`. The user
approves the step → `running:screen` → screen step runs synchronously
through its compose substeps → gate=auto chains into `runWireframeStage`.

---

## 14.3 Per-item review walk (zoomed in)

This is the heart of the M14 model. Drawn for the workflow step but
the screens fanout walk works identically.

```mermaid
flowchart TD
    A[Stage runner enters fanout substep] --> B{Items in partialResults<br/>AND reviewed?}
    B -->|yes, all| Z[Reduce + finalize step]
    B -->|no| C[Find first not-yet-reviewed item]

    C --> D{Already in<br/>partialResults?}
    D -->|yes harvested| E[Skip generation - reuse value]
    D -->|no| F[LLM call: generate item N]
    F --> E

    E --> G[Persist itemReviewState]
    G --> H[Emit slot_item_ready N]
    H --> I[Set state review:item N]
    I --> J[Kick lookahead N+1 background]
    J --> K{User action?}

    K -->|approve N| L[Mark N reviewed]
    L --> M[Harvest lookahead N+1 if ready]
    M --> N[Re-dispatch stage]
    N --> B

    K -->|chat change request| P[Drift check]
    P -->|COMPATIBLE| Q[Impact analyzer LLM]
    Q --> R[For each affected item:<br/>clear from partialResults<br/>mark needsReReview]
    R --> S[Abort all lookaheads]
    S --> N
    P -->|FLAG / DRIFT| T[Banner only - no change]
    T --> K

    K -->|rollback to phase1| Y[Snapshot + clear slots]
    Y --> AA([phase1])
```

---

## 14.4 Wireframe stage internals

The wireframe stage walks two engine steps in sequence. M14.10b added a
skip-when-populated guard around `wireframeData` so re-dispatch during
the per-screen review walk doesn't burn redundant LLM calls.

```mermaid
flowchart TD
    Entry["runWireframeStage entry"] --> Check{"slot[wireframeData]<br/>populated?"}

    Check -->|yes - resume| SkipData[Reuse existing<br/>wireframeData slot]
    Check -->|no - first pass| RunData[Set running:wireframeData]
    RunData --> DataLLM[engine.runStep wireframeData<br/>~15-30s LLM call]
    DataLLM --> PersistData[Persist slot + diff summary]

    SkipData --> ToHtml[Set running:wireframeHtml]
    PersistData --> ToHtml

    ToHtml --> CheckShell{"shell substep in<br/>priorSubResults?"}
    CheckShell -->|no - first pass| EmitShell[Emit Building index.html]
    CheckShell -->|yes - resume| NoShellEmit[Skip the misleading<br/>started ticker]

    EmitShell --> HtmlStep[engine.runStep wireframeHtml<br/>compose: shell then screens fanout]
    NoShellEmit --> HtmlStep

    HtmlStep --> HtmlPause{Result?}
    HtmlPause -->|paused| HtmlPersist[persistAndEmitPause<br/>kickLookaheadAfterPause]
    HtmlPersist --> HtmlReturn(["Return - state is review:item:wireframeHtml"])

    HtmlPause -->|completed| HtmlFinal[Persist wireframeFiles slot<br/>Clear itemReviewState<br/>Transition to review:wireframeHtml]
    HtmlFinal --> Done(["Done - user reviews final"])
```

**Why the skip-when-populated guard matters:** before M14.10b, every
approve in the screens fanout walk re-dispatched the whole wireframe
stage. The outer stage runner unconditionally re-ran `wireframeData`,
burning a 15–30 second LLM call AND generating a non-deterministic
new sample data set (different from what already-reviewed screens
referenced). Now `wireframeData` regens only when the cascade
dispatcher explicitly clears it (Screen Inventory iteration or
Sample Data iteration).

---

## 14.5 User interaction types and their server flows

| User action | API endpoint | What the server does |
|---|---|---|
| Type first message | POST /api/chat | startSession + op-1-0 contract draft |
| Type message in phase1 | POST /api/chat | runConversation → question / edit / append |
| Click Done | POST /api/phase/complete | op-1-2 validate → auto-run first phase2 stage |
| Click Approve (review:step) | POST /api/approve | dispatchPrdStage(nextStep) |
| Click Approve (review:item) | POST /api/approve {itemId} | Mark reviewed + harvest lookahead + re-dispatch same step |
| Click Mark reviewed → next | (same as above) | Same — itemId comes from current state |
| Type message in review:* | POST /api/chat | classifier → drift → impact analyzer OR cascade preview |
| Click Confirm cascade banner | POST /api/cascade/confirm | dispatchCascade with the pending preview |
| Click Cancel cascade banner | POST /api/cascade/confirm action=cancel | Clear pending preview |
| Click Rollback | POST /api/rollback | Snapshot phase2 → clear slots → phase1 |
| Click iframe link to other screen | GET /api/wireframe/[sessionId]/[path] | Serve fileset or partial HTML |

---

## 14.6 Background work — what runs without user input

```mermaid
flowchart LR
    Approve[User clicks approve item N] --> Mark[Mark N reviewed - sync]
    Mark --> Harvest[Harvest lookahead N+1 if completed - sync]
    Harvest --> ReDispatch[Re-dispatch stage]

    subgraph "Background tasks - not blocking the SSE stream"
        LookaheadKick["Lookahead kick: generate N+1<br/>in background AbortController"]
        DiffSummary["Diff summary LLM call<br/>after every setSlot"]
    end

    ReDispatch -.->|after pause emits| LookaheadKick
    Mark -.->|fired on slot write| DiffSummary

    LookaheadKick -.->|writes to in-memory store| HarvestNext["Next /api/approve<br/>harvests these"]
    DiffSummary -.->|appendDiffSummary| ChangeLog["session.changeLog<br/>(persistent)"]
```

**Lookahead** uses the in-memory `lookaheadStore`. Tasks are aborted
on rollback, iteration during review:item, or session destroy. Lost
on server restart — that's acceptable because they're a latency
optimization, not correctness.

**Diff summaries** are fire-and-forget LLM calls (op-1-9). They
attach 1-2 sentence change descriptions to the latest changelog
entry, surfaced in the History panel.

---

## 14.7 Why the approve button is briefly disabled after click

Common confusion: the iframe already shows the next screen (because
lookahead pre-generated it), but the approve button stays disabled
for a few seconds. Why?

The `streaming` flag in the React store stays true while the SSE
connection from `/api/approve` is open. Even though the next item's
content arrived early via lookahead harvest, the server is still
processing the re-dispatch chain:

```mermaid
sequenceDiagram
    actor U as User
    participant UI
    participant API as /api/approve
    participant M as Manager
    participant Stg as Stage runner

    U->>UI: click Mark reviewed → next
    UI->>API: POST /api/approve
    API->>M: approve
    M->>UI: SSE: slot_item_marked (reviewed)
    Note over UI: streaming=true → button disabled
    M->>UI: SSE: slot_item_ready (N+1 from harvest)
    Note over UI: iframe shows N+1
    M->>Stg: re-dispatch
    Note over M,Stg: BEFORE M14.10b: wireframeData regen (~15s)<br/>AFTER M14.10b: skipped, ~30ms
    Stg-->>M: paused at N+1
    M->>UI: SSE: state(review:item N+1), complete
    Note over UI: streaming=false → button enabled
```

After M14.10b, the gap between "iframe shows N+1" and "button enabled"
shrinks from ~15s to under 100ms. The button now shows **Working…**
during whatever brief window remains.

---

## 14.8 How to read the dev-server logs

Every significant event in the request lifecycle emits one log line:

```
[hh:mm:ss.SSS] [level] [tag] [sess:xxxxxxxx] action k=v k=v...
```

Tags (left-to-right roughly follows the call chain):

| Tag | Source | What it tells you |
|---|---|---|
| `api:chat` `api:approve` `api:cascade` `api:rollback` `api:phaseComplete` | API route entry | The user just clicked something |
| `session:start` `session:approve` `session:itemApprove` `session:rollback` `session:completePhase1` `session:confirmCascade` `session:cancelCascade` | manager.ts entry | High-level flow decision |
| `chat:route` `chat:reviewItem` | manager.ts message router | Which kind of chat (phase1, review-step, review-item) and the classifier results |
| `cascade:prd` | phase2-cascade.ts | Which cascade branch ran + itemReviewState clears |
| `stage:workflow` `stage:screen` `stage:wireframe` `stage:generic` | Stage runners | Entry, pause-at-item, error rollback |
| `engine:runStep` | pipeline/engine.ts | Step start / completed / paused with stepId+itemId |
| `runner:fanout` `runner:compose` `runner:compose:itemReview` | pipeline/runners/*.ts | Per-substep and per-item generation, skip-already-reviewed, pause |
| `itemreview:persistAndEmitPause` `itemreview:partialReduce` `itemreview:lookahead` `itemreview:harvest` | session-manager/item-review.ts | Pause-state persistence and lookahead orchestration |
| `lookahead:kick` `lookahead:abortAll` | session-manager/lookahead-store.ts | Background task lifecycle |
| `llm:call` | operations/executor.ts | Every LLM round-trip (role, attempt, elapsedMs, outputLen) |
| `storage:setSlot` `storage:setState` `storage:setItemReviewState` `storage:clearSlot` `storage:markSlotForRegen` | storage/file-storage.ts | Every persistence write |
| `sse:emit` | streaming/sse-writer.ts | Every notable SSE event (skips `slot_delta` / `slot_item_progress` / `chunk` noise) |

`LOG_LEVEL` env var sets verbosity: `trace` (very chatty), `info`
(default in dev), `warn`, `error`. Set in `.env.local` to override.

---

## 14.9 Common patterns when reading a log

**A successful walk through N items, no iteration:**

```
api:approve → session:itemApprove → storage:setItemReviewState (reviewed+=1)
            → sse:emit slot_item_marked (reviewed)
            → itemreview:harvest (if lookahead ready) → sse:emit slot_item_ready
            → session:itemApprove re-dispatching
            → stage:* → engine:runStep → runner:compose:itemReview
              → pausing for review (or all items reviewed → reducing substep)
            → itemreview:persistAndEmitPause → storage:setItemReviewState
            → sse:emit state(review:item OR review)
            → lookahead:kick (next item N+1)
            → sse:emit complete
```

**User iterates mid-review (per-item path):**

```
api:chat → chat:route state=review:item
       → chat:reviewItem entering per-item iteration
       → llm:call (classifier op-2-9)
       → chat:reviewItem classifier result mode=change
       → llm:call (drift check op-2-10)
       → chat:reviewItem drift result COMPATIBLE
       → llm:call role=fast (impact analyzer op-2-11)
       → chat:reviewItem classified items affected=[…]
       → itemreview:lookahead aborting all lookaheads
       → storage:setItemReviewState (clear affected from partialResults)
       → sse:emit slot_item_marked status=updated (per affected item)
       → stage:* → engine:runStep → runner:compose:itemReview
         → generating item / pausing for review
       → sse:emit slot_item_ready, state(review:item), complete
```

**A wireframeHtml.screens approve (the workflow that exposed M14.10b):**

```
api:approve → session:itemApprove (wireframeHtml, screen X) reviewedNow=N
            → sse:emit slot_item_marked X reviewed
            → itemreview:harvest (next screen if ready)
            → sse:emit slot_item_ready next-screen
            → stage:wireframe entering
            → stage:wireframe wireframeData populated — skipping regen   ← M14.10b
            → storage:setState running:wireframeHtml
            → engine:runStep wireframeHtml (compose, shell already done)
            → runner:compose substep starting substepId=screens
            → runner:compose:itemReview pausing for review next-screen
            → sse:emit state(review:item next-screen), complete
```

The whole sequence after click is now <100ms (excluding lookahead-LLM
backgrounded work). Before M14.10b it was 15–30 seconds because the
wireframeData step ran on every approve.
