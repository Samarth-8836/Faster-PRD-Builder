# Chapter 15 — How the PRD Builder works (plain-language guide)

> Last touched: 2026-05-12 (M14.10b). This is the non-technical
> companion to [chapter 14](14-app-workflow-visualization.md). Read
> this one to build a mental model of what the app does and what
> happens when you click things. Each section ends with a small
> **🔧 Technical aside** that points to where chapter 14 (or other
> chapters) explain the same thing using code-level terms — so a
> technical reader can use this chapter as a launchpad to the
> implementation.
>
> If you've never used the app before: read sections 15.1–15.3 in
> order. If you want to understand a specific button you clicked:
> jump to section 15.4. If you're trying to figure out why the app
> is waiting: section 15.6.

---

## 15.1 What the PRD Builder actually is

You give it **one sentence** describing a software product you want to
build. It gives you back:

1. A clear **Project Contract** (the personas, the data, the goals)
2. A **map of workflows** the user will go through, each with a
   diagram you can look at
3. An **inventory of screens** the product needs, each with a
   clickable HTML mockup
4. A **complete clickable wireframe** of the whole site — index
   page + per-screen pages — that you can navigate like a real
   product

All four things appear in your browser as you go. You can chat with
the app at any point to refine anything you don't like, and the app
figures out which parts need to be redrawn.

**🔧 Technical aside.** Each of the four outputs lives in what the
code calls a *slot*. The slot vocabulary plus the order they're
produced is the *pipeline*; the PRD-Builder pipeline is defined in
`src/lib/pipeline/configs/prd-builder.ts`. See
[chapter 02](02-pipeline-framework.md) for the framework and
[chapter 09](09-pipelines-implementations.md) for the PRD pipeline's
specifics.

---

## 15.2 The journey, top-down

Here's the whole journey from "I have an idea" to "I have a clickable
wireframe":

```mermaid
flowchart TD
    A[You type a one-line idea] --> B[The app drafts a Project Contract]
    B --> C{Happy with the contract?}
    C -->|edit via chat| B
    C -->|click Done| D[The app generates workflows<br/>one at a time, with diagrams]
    D --> E[You review each workflow<br/>and approve when ready]
    E --> F[All workflows approved]
    F --> G[The app figures out the screens<br/>your product needs]
    G --> H[The app generates each screen as<br/>a clickable HTML mockup]
    H --> I[You review each screen mockup<br/>and approve when ready]
    I --> J[All screens approved]
    J --> K[The app assembles the<br/>full clickable wireframe]
    K --> L{Happy with the final result?}
    L -->|click Approve| M([Done - your wireframe is locked])
    L -->|chat a change| N[The app figures out what's affected<br/>and redoes only that part]
    N --> L

    style M fill:#10b981,color:#fff
```

You can also **roll back** at any point — that takes you back to
editing the Project Contract, but the app remembers what came after
so if your edit didn't change anything meaningful you don't have to
redo all the work.

**🔧 Technical aside.** The "Happy with X?" diamonds are *review
gates* — the app pauses in `review:<stepId>` lifecycle state and
waits for you to either click approve or type a change. The "you
review each workflow/screen" rows are `review:item` lifecycle
variants — a sub-gate that pauses on every item the AI generates,
not just at the end of each step. See
[chapter 13](13-per-item-review.md) and chapter 14 §14.1.

---

## 15.3 What you actually see on screen

The browser shows you four areas:

```
┌─────────────────────────────────────────────────────┬──────────────┐
│  TOP TABS: [Contract] [Workflows] [Screens] [Wire-  │              │
│            frame]                                    │              │
│                                                       │              │
│  ┌─────────────────────────────────────────────┐    │              │
│  │  Whatever the currently-selected top tab    │    │   CHAT       │
│  │  shows. This is the WRITTEN artifact:       │    │   PANEL      │
│  │    • Project Contract (markdown)            │    │              │
│  │    • Workflow Map (markdown + mermaid)      │    │   Type any   │
│  │    • Screen Inventory (markdown)            │    │   change or  │
│  │    • Final wireframe (live HTML iframe)     │    │   question   │
│  │                                              │    │   here. The  │
│  └─────────────────────────────────────────────┘    │   app figures│
│                                                       │   out what   │
│  When you're reviewing items one-by-one, the         │   you mean.  │
│  area below splits in half. Bottom shows:             │              │
│                                                       │              │
│  ┌─[item1] [item2] [item3] ─────────────────────┐    │              │
│  │  For Workflows: a mermaid diagram             │    │              │
│  │  For Screens:   the clickable mockup iframe   │    │              │
│  │                              [Mark reviewed→] │    │              │
│  └───────────────────────────────────────────────┘    │              │
└─────────────────────────────────────────────────────┴──────────────┘
```

The top half always shows the "written" artifact (text, markdown,
or the final wireframe). The bottom half only appears when the app
is generating individual workflows or screens one at a time, and
shows the visual for whichever item you're focused on.

**🔧 Technical aside.** Top tabs map 1:1 to slots; bottom tabs map
1:1 to items inside a paused fanout substep. The split-layout
component is `DocumentPanel` in `src/components/`; the bottom-tabs
component is `PerItemTabPanel`. See
[chapter 08](08-client-ui.md) §8.4 and chapter 14 §14.3.

---

## 15.4 What happens when you click X

This section is a lookup table for every action you can take. Each
action is described in plain English, with a brief description of
what the app does and (in the aside) where to find the code.

### 15.4.1 You type your first idea and hit send

**You see:** A short product name appears at the top, then the
Project Contract starts streaming into the top panel sentence by
sentence.

**What the app does:**
1. Creates a new session with a unique ID and stores it on disk.
2. Asks the AI to suggest a product name (runs in parallel).
3. Asks the AI to draft a full Project Contract from your one-liner.
   This is streamed as it's generated so you see it appear live.
4. Once the contract is fully drafted, the chat panel shows the
   AI's summary of what it understood.

**🔧 Technical aside.** This is `POST /api/chat` with no
`sessionId` body field → `SessionManager.startSession()` →
operations `op-1-0` (contract draft) and `op-0-0` (title). Both
LLM calls use the default model role. Chapter 14 §14.2 step 1–4.

### 15.4.2 You type more messages while still in the contract phase

**You see:** Either an answer to your question (if you asked one),
or the contract updates with your requested change.

**What the app does:** The chat message is sent to the AI with the
current contract attached. The AI decides whether it's a question
(answers in chat) or an edit (rewrites the contract). If it's an
edit, the contract panel updates.

**🔧 Technical aside.** Same `/api/chat` endpoint → `handleMessage`
in state `phase1` → `runConversation` (op-1-1) decides
question/edit and either streams an answer or rewrites the
projectContract slot.

### 15.4.3 You click "Done"

**You see:** A green PASS banner (or a red FAIL with reasons), then
the workflows start being generated.

**What the app does:**
1. Asks the AI to **validate** the contract — checks for missing
   personas, vague goals, internal contradictions.
2. If PASS: locks the contract and starts the workflow phase.
3. If FAIL: shows you the issues; you fix the contract in chat and
   click Done again.

**🔧 Technical aside.** `POST /api/phase/complete` →
`completePhase1` → `runValidate` (op-1-2) → on PASS, transitions
to `phase1_complete` then `running:workflow` and calls
`runWorkflowStage`. Chapter 14 §14.1, §14.2 step 6–8.

### 15.4.4 You click "Mark reviewed → next" on a workflow or screen

**You see:** The current item gets a ✓ checkmark and shows up in
the written panel above. The next item appears in the bottom panel
— often **almost instantly**, because the app pre-generated it in
the background while you were reading.

**What the app does:**
1. Marks the current item as reviewed.
2. Checks if the next item was already pre-generated (it usually
   was — see §15.6 below).
3. If pre-generated: shows it immediately.
4. Otherwise: generates it now (takes 10–30 seconds).
5. Pauses on the new item, waiting for you to review it.
6. Kicks off background pre-generation of the item AFTER this one.

**Why the button might briefly be greyed out:** Even when the next
item appears instantly, the app's connection to the server has to
finish wrapping up the previous item before you can mark the new
one reviewed. The button shows **Working…** while this is
happening; it's usually under a second.

**🔧 Technical aside.** `POST /api/approve` with `itemId` →
`handleItemApprove` → mark reviewed → `harvestAndEmitLookahead` →
re-dispatch stage → fanout pauses on next unreviewed item.
Chapter 13 §13.5 and chapter 14 §14.3, §14.6, §14.7.

### 15.4.5 You type a change request in chat while reviewing an item

**You see:** A loading indicator in the chat, then either:
- An answer (if the AI thinks you asked a question)
- A drift warning (if your change conflicts with the contract)
- Or the app silently updates the item(s) that need to change

**What the app does:**
1. Asks the AI **what kind of message this is** — question, edit
   to this item, or edit to a different step.
2. If it's a contract-incompatible change: shows a drift banner;
   nothing else happens.
3. If it's a change to this exact item: figures out which other
   items are also affected (the **impact analyzer**), redoes only
   those, and leaves the rest of your approvals intact.
4. If it's a change to a different step (e.g. you want to change a
   workflow while reviewing a screen): shows you a **plan** of
   what'll be redone and asks you to confirm.

**The impact analyzer is the key piece.** Without it, any change
would mean redoing everything from scratch. With it, "make screen 3
use a sidebar" might affect only screen 3 and screen 1 (because
they share a layout), and screens 2, 4, 5 keep their ✓ status
without a single extra AI call.

**🔧 Technical aside.** This is `handlePhase2ReviewItemChat` →
`runPhase2Conversation` (classifier op-2-9) → `runDriftCheck`
(op-2-10) → either cross-step cascade preview OR
`runItemImpactAnalysis` (op-2-11, fast model). Chapter 13 §13.8 and
chapter 14 §14.3 "chat change" branch.

### 15.4.6 You click "Confirm" on a cascade plan banner

**You see:** Progress messages roll through as the app redoes the
affected steps from earliest to latest.

**What the app does:** The plan from §15.4.5 tells the app exactly
which steps to redo. It clears those parts, redoes them with the
change baked in, then puts you wherever the plan said you'd land
(usually the first review gate after the changes).

**🔧 Technical aside.** `POST /api/cascade/confirm` →
`confirmCascade` → `dispatchCascade` → PRD's
`runPhase2Cascade` (per-step impact functions, each clearing
downstream slots + itemReviewState then re-running the stage).
Chapter 14 §14.5; the cascade dispatcher is
`src/lib/session-manager/phase2-cascade.ts`.

### 15.4.7 You click "Rollback to Phase 1"

**You see:** All the post-contract artifacts disappear. You're
back to editing the contract.

**What the app does:**
1. Takes a snapshot of everything generated so far.
2. Wipes the workflows, screens, wireframe from view.
3. Puts you back into contract-editing mode.

When you click Done again:
- If your edit didn't actually change the contract (just typo fixes
  etc.), the snapshot is restored — no AI work needed.
- If you really changed something, the snapshot is discarded and
  everything regenerates from scratch.

**🔧 Technical aside.** `POST /api/rollback` →
`rollbackToPhase1` → snapshot to `Session.suspended` → clear
non-anchor slots → set state to `phase1`. Restore-or-regen
decision happens at the next `completePhase1` via
`contractsMatch`. Chapter 14 §14.1 rollback edges; chapter 06
§6.7.

### 15.4.8 You click somewhere inside the wireframe iframe (a link to another screen)

**You see:** Either the destination screen, or a friendly
"Screen not yet ready" page with a Back button.

**What the app does:** The wireframe is just static HTML files
served by the app. If you click a link to a screen that already
exists, you see it. If you click to one that hasn't been generated
yet (during the per-screen walk), the app serves a placeholder so
you don't end up stuck.

**🔧 Technical aside.** Iframe `src` points to
`/api/wireframe/[sessionId]/[...path]`. Route resolution:
final fileset → partial HTML from `itemReviewState` →
self-contained placeholder. Chapter 13 §13.11.

---

## 15.5 Why the app pauses on each item

The most distinctive thing about the PRD Builder is that it doesn't
hand you "5 workflows" in one big dump. It shows you workflow 1
with its diagram, lets you look at it, and then asks you to
approve before it moves on.

There are two reasons for this:

1. **You catch problems early.** If workflow 1 misunderstood
   something fundamental, fixing it now means workflows 2-5 won't
   inherit that misunderstanding. If the app handed you all 5 at
   once, fixing the bad one would mean redoing the whole batch.

2. **You stay engaged.** Reading 5 dense workflow markdowns at once
   is overwhelming. Reading one, then the next, then the next, is
   how humans actually digest things.

To keep things fast, the app **pre-generates the next item in the
background** while you're reviewing the current one. So when you
click Mark reviewed → next, the next workflow or screen usually
appears almost instantly.

**🔧 Technical aside.** The two-level review (each item, then the
whole step) is implemented as the `review:item` lifecycle variant +
`gate: "review"` on the outer step. Background pre-generation is
the lookahead store (in-memory; aborted on iteration/rollback).
Chapter 13 §13.2 + §13.6, chapter 14 §14.6.

---

## 15.6 What's happening when you're waiting

When the app shows a spinner or the Mark reviewed button is greyed
out, here's roughly what's going on:

| You see | What's actually happening | How long |
|---|---|---|
| Contract streaming letter-by-letter | AI is writing the contract live | 5–10 seconds |
| "Designing workflows" | AI is figuring out what workflows exist | 5–15 seconds |
| Workflow item appearing | AI is writing the detail for one workflow + its diagram | 15–35 seconds |
| Next workflow appearing instantly | Pre-generated in the background already | < 1 second |
| Screen Inventory streaming | AI is listing the screens the product needs | 10–30 seconds |
| Per-screen HTML appearing | AI is writing one clickable mockup | 15–50 seconds |
| **Working…** on the approve button | Server is finishing the previous request | < 1 second |
| "Generating realistic sample data" | AI is making up plausible task names etc. | 15–30 seconds (only the first time) |
| Drift check after a chat change | AI is checking if your change conflicts with the contract | 5–30 seconds |
| Impact analyzer | AI is figuring out which items your change affects | 15–30 seconds |

**Background work the app does that you don't see:**

- **Pre-generates the next item** while you're reviewing the
  current one. So your second-and-onwards approvals feel instant.
- **Writes a one-sentence change summary** every time something
  updates, so the History panel has nice readable descriptions.

If the next item is taking a long time to appear, it's usually
because the AI was slow to respond to the pre-fetch — the app
isn't doing anything wrong, it's just waiting on the AI.

**🔧 Technical aside.** Lookahead = `lookaheadStore.ts` (Map of
AbortController-backed promises, keyed by session+step+item). Diff
summaries = `fireDiffSummary` fired after every `setSlot`, using
the fast model role. Chapter 14 §14.6.

---

## 15.7 When you change something, what gets redone?

The app tries hard to **only redo what your change affects**, not
the whole thing. This depends on what you change:

```mermaid
flowchart TD
    Start[You make a change in chat] --> Where{What did you change?}

    Where -->|Contract-level<br/>new persona,<br/>new feature| Roll[You'll be asked to roll back to<br/>contract editing - too foundational]

    Where -->|A specific workflow| WfImpact[AI figures out which workflows<br/>also depend on what you changed]
    WfImpact --> WfRedo[Only those workflows are redone<br/>your other approvals stay]

    Where -->|A specific screen| ScImpact[AI figures out which screens<br/>share layout/data with this one]
    ScImpact --> ScRedo[Only those screens are redone<br/>others keep their reviewed status]

    Where -->|Screen list itself<br/>add/remove a screen| Cascade[Confirmation shown - this<br/>regenerates Screen Inventory<br/>and the affected screen mockups]

    Where -->|Sample data only<br/>change a task name| DataOnly[Just the sample data is redone<br/>screen layouts are preserved]
```

The principle: changes are **scoped surgically** by the AI. If
you change one screen, the app doesn't blow away the other four
reviewed screens — it figures out which ones genuinely share
something with your change and only redoes those.

**🔧 Technical aside.** Two mechanisms here:
1. *Cross-step cascade* (chapter 14 §14.5 "Type message in
   review:*") — slot-level invalidation following the dependency
   graph. PRD has hand-tuned per-step impact functions in
   `phase2-cascade.ts` (e.g. wireframeData-only changes patch
   `data.js` in-place without redoing HTML).
2. *Per-item impact analyzer* (chapter 13 §13.8) — within a
   single step's items, an LLM call classifies each item as
   affected/unaffected and only the affected ones get cleared
   from `partialResults`.

---

## 15.8 What gets saved and what doesn't

Everything you can see in the UI is saved to disk in a single JSON
file per session. If you reload the browser or come back tomorrow,
the app picks up exactly where you left off — same contract, same
reviewed workflows, same paused-at-screen state.

What's NOT saved (lost on reload or server restart):
- **Pre-generation work in flight.** If the app is busy pre-fetching
  the next screen and you reload, that work is thrown away. The
  app will redo it when you click approve — no information is
  lost, just a few seconds of work.
- **Cascade plan banners.** If the app showed you "here's what
  will be redone, click Confirm" and you reload before clicking,
  the plan is gone. You'd need to retype your change. (The plan
  also expires automatically after 5 minutes.)

What's NOT shared across sessions:
- Each session has its own contract, workflows, screens, wireframe.
- The session list is shown in the sidebar; click any one to
  resume.

**🔧 Technical aside.** Persistence is one JSON file per session at
`data/sessions/<id>.json`. The `Session` shape includes all slots,
state, chat, changelog, and `itemReviewState`. Ephemeral state
(lookahead store, pending preview store) is in-memory and
session-keyed. Chapter 03 (storage) and chapter 14 §14.6.

---

## 15.9 Putting it all together

Here's the whole story in one diagram, in plain language:

```mermaid
flowchart TB
    subgraph You["What YOU do"]
        U1[Type one-line idea]
        U2[Read contract / edit if needed]
        U3[Click Done]
        U4[Review each workflow + approve]
        U5[Approve all workflows = move to screens]
        U6[Review each screen mockup + approve]
        U7[Approve last screen = finalize wireframe]
        U8[Click around the wireframe to test it]
        U9[Make changes via chat - any time]
    end

    subgraph App["What the APP does"]
        A1[Draft Project Contract via AI]
        A2[Validate contract]
        A3[Discover workflows]
        A4[Generate workflow 1 + diagram]
        A5[Pre-generate workflow 2 in background]
        A6[List the screens the product needs]
        A7[Generate sample data]
        A8[Build the site shell index page]
        A9[Generate screen mockup 1]
        A10[Pre-generate screen 2 in background]
        A11[Assemble final clickable site]
    end

    U1 -->|first message| A1
    A1 -.shown live in panel.-> U2
    U2 -->|click Done| A2
    A2 -->|PASS| A3 --> A4
    A4 -.shown in bottom tab.-> U4
    U4 -->|approve workflow 1| A5
    A5 -.shown when approved.-> U4
    U4 -.repeat until done.-> U5
    U5 --> A6 --> A7 --> A8 --> A9
    A9 -.shown in bottom tab.-> U6
    U6 -.repeat until done.-> U7
    U7 --> A11
    A11 -.shown in Wireframe tab.-> U8

    U9 -.->|change request| A12[AI figures out impact<br/>and redoes only what's affected]
    A12 -.-> U2
```

That's the entire app. Everything else is implementation detail —
how the AI calls are batched, how the panels split, how the cache
works. The user-facing story is: **idea in, clickable wireframe
out, with surgical revisions on the way**.

**🔧 Technical aside.** This is the same flow drawn technically in
chapter 14 §14.2. The differences from the technical version: this
one says "the app" where chapter 14 says "SessionManager" /
"PipelineEngine"; this one says "AI" where chapter 14 says "LLM"
/ "op-N-N"; this one says "saved on disk" where chapter 14 says
"FileStorage.writeSession". Use this chapter when explaining
the product; use chapter 14 when reading the code.
