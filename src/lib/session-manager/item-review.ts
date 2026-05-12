/**
 * M14 helpers for the per-item review lifecycle. Used by both the
 * generic stage runner and the PRD-specific stage wrappers so the
 * persistence + SSE emission for a paused fanout is consistent.
 *
 * M14.5 added lookahead kicking + harvesting on top of M14.1's
 * pause/emit/persist pattern.
 */

import type { ModelRole } from "@/lib/llm/config";
import { log } from "@/lib/logging";
import { runOneComposeFanoutItem, type RunStepResult } from "@/lib/pipeline";
import { getPipeline } from "@/lib/pipeline/configs";
import type { SessionLifecycle } from "@/lib/pipeline/state";
import type {
  ChangeHistoryWindow,
  ComposeFanoutSubstep,
  ComposeRunner,
  SlotPayload,
  StepConfig,
  StepContext,
  StepId,
} from "@/lib/pipeline/types";
import { type SSEWriter } from "@/lib/streaming";
import {
  getStorage,
  type IStorage,
  type ItemReviewState,
} from "@/lib/storage";
import * as lookaheadStore from "./lookahead-store";

/** A `RunStepResult` narrowed to the paused variant. */
export type PausedRunStepResult = Extract<RunStepResult, { kind: "paused" }>;

/** Persist the paused-fanout state, emit `slot_item_ready` + `state`, and
 *  transition lifecycle to `review:item`. Caller returns immediately
 *  after invoking this — the request is done; the next user approve
 *  will resume.
 *
 *  M14.7: also calls the step's `partialReduce` (if defined) to emit
 *  a progressive top-panel slot update so the user sees text of
 *  generated items in the main artifact view, not just the bottom
 *  per-item panel. */
export async function persistAndEmitPause(args: {
  sessionId: string;
  /** The slot id the step's outputs eventually land in. Convention: the
   *  step's `produces[0]`. The `slot_item_ready` SSE carries this so
   *  the client knows which top-tab the per-item content belongs to. */
  slotId: string;
  result: PausedRunStepResult;
  sse: SSEWriter;
  /** Optional override storage instance (for testability). */
  storage?: IStorage;
  /** Existing reviewed flags to preserve across pause cycles (so a
   *  user's "I've already reviewed item 1" survives when item 2 is
   *  produced). Empty for the first pause. */
  existingReviewed?: Record<string, boolean>;
  /** Existing needs-re-review flags to preserve (M14.6 territory; M14.1
   *  passes empty). */
  existingNeedsReReview?: Record<string, boolean>;
}): Promise<void> {
  const storage = args.storage ?? getStorage();
  const stepIdStr = String(args.result.stepId);

  const itemReviewState: ItemReviewState = {
    reviewed: { ...(args.existingReviewed ?? {}) },
    needsReReview: { ...(args.existingNeedsReReview ?? {}) },
    generationOrder: args.result.generationOrder,
    partialResults: args.result.partialResults,
    pausedSubStepId: args.result.subStepId,
    priorSubResults: args.result.priorSubResults,
  };
  log.info(
    "itemreview:persistAndEmitPause",
    args.sessionId,
    "persisting paused state",
    {
      stepId: stepIdStr,
      itemId: args.result.itemId,
      itemIndex: args.result.itemIndex,
      total: args.result.total,
      generationOrder: args.result.generationOrder,
      reviewedCount: Object.keys(itemReviewState.reviewed).length,
    }
  );
  await storage.setItemReviewState(
    args.sessionId,
    stepIdStr,
    itemReviewState
  );

  // M14.7: progressive top-panel update. Persist + emit the partial
  // slot BEFORE the slot_item_ready so the top panel shows generated
  // text by the time the bottom tab focuses on this item.
  await emitPartialSlotForStep({
    sessionId: args.sessionId,
    stepId: args.result.stepId,
    sse: args.sse,
    storage,
  });

  // Surface the just-produced item so the UI can render it (M14.2+
  // bottom-tabs; M14.1 just logs/observes).
  args.sse.send({
    type: "slot_item_ready",
    slotId: args.slotId,
    stepId: stepIdStr,
    subStepId: args.result.subStepId,
    itemId: args.result.itemId,
    itemIndex: args.result.itemIndex,
    total: args.result.total,
    payload: args.result.partialResults[args.result.itemId],
  });

  const lifecycle: SessionLifecycle = {
    kind: "review:item",
    stepId: args.result.stepId as StepId,
    subStepId: args.result.subStepId,
    itemId: args.result.itemId,
    itemIndex: args.result.itemIndex,
    total: args.result.total,
  };
  await storage.setState(args.sessionId, lifecycle);
  args.sse.send({ type: "state", state: lifecycle });
}

/** M14.7: call the compose runner's `partialReduce` (if defined) to
 *  build a progressive top-panel slot payload from the current
 *  itemReviewState, persist it, and emit a `slot` event. No-op if
 *  the step isn't compose-runner or has no partialReduce.
 *
 *  Called from:
 *   - `persistAndEmitPause` after each pause so the top panel updates
 *     as items arrive.
 *   - `handleItemApprove` after marking an item reviewed so the
 *     "include mermaid only after approval" UX works.
 *   - `harvestAndEmitLookahead` after merging harvested results.
 *
 *  Safe to call repeatedly; idempotent (setSlot just bumps version). */
export async function emitPartialSlotForStep(args: {
  sessionId: string;
  stepId: StepId;
  sse: SSEWriter;
  storage?: IStorage;
}): Promise<void> {
  const storage = args.storage ?? getStorage();
  const session = await storage.getSession(args.sessionId);
  if (!session) return;
  const pipeline = getPipeline(session.pipelineId);
  const step: StepConfig | undefined = pipeline.steps.find(
    (s) => s.id === args.stepId
  );
  if (!step || step.runner.kind !== "compose") return;
  const runner = step.runner as ComposeRunner;
  if (!runner.partialReduce) return;

  const stepIdStr = String(args.stepId);
  const review = session.itemReviewState?.[stepIdStr];
  if (!review || !review.pausedSubStepId) return;

  const subResults = review.priorSubResults ?? {};
  const ctx: StepContext = {
    sessionId: args.sessionId,
    inputs: session.slots,
    priorOutputs: session.regenContext,
    subResults,
  };

  let slots: Record<string, SlotPayload>;
  try {
    slots = runner.partialReduce(
      subResults,
      review.pausedSubStepId,
      review.partialResults,
      review.generationOrder,
      review.reviewed,
      ctx
    );
  } catch (err) {
    log.warn(
      "itemreview:partialReduce",
      args.sessionId,
      "partialReduce threw — skipping progressive update",
      { stepId: stepIdStr, substepId: review.pausedSubStepId },
    );
    return;
  }

  for (const [slotId, payload] of Object.entries(slots)) {
    log.info(
      "itemreview:partialReduce",
      args.sessionId,
      "emitting partial slot",
      { stepId: stepIdStr, slotId, kind: (payload as { kind?: string }).kind }
    );
    await storage.setSlot(args.sessionId, slotId, payload);
    // M14.9: mark the slot event partial so the client doesn't clear
    // its per-item bottom-panel mirror. The canonical step-finalize
    // slot emission (from the stage runner's setSlot+sse.send loop)
    // omits the flag and signals the client to clean up.
    args.sse.send({ type: "slot", slotId, payload, partial: true });
  }
}

/** M14.5: kick background lookahead tasks for the next N items in the
 *  paused fanout substep. The N is the substep's `lookahead` config
 *  (default 0 = no lookahead). Tasks run in the background after this
 *  function returns; their results land in `lookahead-store`, where
 *  the NEXT /api/approve request harvests them via
 *  `harvestAndEmitLookahead`.
 *
 *  Currently only compose-fanout substeps with itemReview are
 *  supported (the only pipelines in production use that shape). Bare
 *  fanout-step lookahead would be a small extension if needed. */
export function kickLookaheadAfterPause(args: {
  sessionId: string;
  pipelineId: string;
  paused: PausedRunStepResult;
  /** Slot map at the time of pause (same as what engine.runStep
   *  consumed for ctx.inputs). */
  inputs: Readonly<Record<string, SlotPayload>>;
  /** Optional regen context for cascade preservation (same as
   *  ctx.priorOutputs). */
  priorOutputs?: Readonly<Record<string, SlotPayload>>;
  /** Optional compressed change history (same as
   *  ctx.changeHistory). */
  changeHistory?: ChangeHistoryWindow;
  role?: ModelRole;
}): void {
  const { paused, sessionId, pipelineId, role } = args;
  if (!paused.subStepId) {
    log.trace(
      "itemreview:lookahead",
      sessionId,
      "skipping — bare-fanout lookahead not implemented",
      { stepId: String(paused.stepId) }
    );
    return; // bare-fanout lookahead not implemented
  }

  const pipeline = getPipeline(pipelineId);
  const step = pipeline.steps.find((s) => s.id === paused.stepId);
  if (!step || step.runner.kind !== "compose") return;

  const substep = step.runner.substeps.find(
    (s) => s.id === paused.subStepId && s.kind === "fanout"
  ) as ComposeFanoutSubstep | undefined;
  if (!substep || !substep.itemReview) return;

  const lookahead = substep.lookahead ?? 0;
  if (lookahead <= 0) {
    log.trace(
      "itemreview:lookahead",
      sessionId,
      "skipping — lookahead disabled (lookahead<=0)",
      { stepId: String(paused.stepId), substepId: paused.subStepId }
    );
    return;
  }

  // Build a StepContext mirroring what engine.runStep used. The
  // background task needs the same inputs / priorOutputs /
  // changeHistory; subResults comes from the pause's
  // priorSubResults so the substep.items() / buildUserMessage()
  // calls see the same upstream state they saw during the
  // foreground call.
  const subResults = paused.priorSubResults ?? {};
  const ctx: StepContext = {
    sessionId,
    inputs: args.inputs,
    priorOutputs: args.priorOutputs,
    subResults,
    changeHistory: args.changeHistory,
  };

  // Re-derive the items list using the substep's items() with the
  // priorSubResults captured at pause. items() is expected to be
  // deterministic — same inputs produce the same list.
  let items: readonly unknown[];
  try {
    items = substep.items(ctx, subResults);
  } catch (err) {
    log.warn(
      "itemreview:lookahead",
      sessionId,
      "skipped — items() threw",
      { stepId: String(paused.stepId), substepId: paused.subStepId }
    );
    return;
  }
  const itemIds = items.map((item, idx) => substep.itemId(item, idx));

  const startIdx = paused.itemIndex + 1;
  const kicked: string[] = [];
  for (let i = startIdx; i < startIdx + lookahead && i < items.length; i++) {
    const itemId = itemIds[i]!;
    // Skip if already in partialResults (e.g., this is the second pass
    // and the first item is already done, or M14.6 cached it).
    if (paused.partialResults[itemId] !== undefined) continue;
    // Skip if already pending in the store from a prior kick.
    const item = items[i]!;
    const idx = i;
    kicked.push(itemId);
    lookaheadStore.kick({
      sessionId,
      stepId: String(paused.stepId),
      subStepId: paused.subStepId,
      itemId,
      factory: (signal) =>
        runOneComposeFanoutItem({
          substep,
          ctx,
          subResults,
          item,
          index: idx,
          signal,
          role,
        }),
    });
  }
  if (kicked.length > 0) {
    log.info(
      "itemreview:lookahead",
      sessionId,
      "kicked background tasks",
      {
        stepId: String(paused.stepId),
        substepId: paused.subStepId,
        kicked,
        lookahead,
      }
    );
  }
}

/** M14.5: harvest completed lookahead results for a step, merge them
 *  into Session.itemReviewState.partialResults via storage, and emit
 *  slot_item_ready SSE for each. Returns the refreshed session.
 *
 *  Called at the start of handleItemApprove BEFORE re-dispatching the
 *  stage runner. The fanout runner then sees the merged items in
 *  priorResults and skips them, pausing on whichever next item isn't
 *  already done. */
export async function harvestAndEmitLookahead(args: {
  sessionId: string;
  stepId: string;
  slotId: string;
  sse: SSEWriter;
  storage?: IStorage;
}): Promise<void> {
  const storage = args.storage ?? getStorage();
  const harvested = lookaheadStore.takeAllForStep({
    sessionId: args.sessionId,
    stepId: args.stepId,
  });
  if (harvested.size === 0) {
    log.trace(
      "itemreview:harvest",
      args.sessionId,
      "nothing to harvest",
      { stepId: args.stepId }
    );
    return;
  }
  log.info(
    "itemreview:harvest",
    args.sessionId,
    "harvested lookahead results",
    { stepId: args.stepId, count: harvested.size, items: [...harvested.keys()] }
  );

  const session = await storage.getSession(args.sessionId);
  if (!session) return;
  const review = session.itemReviewState?.[args.stepId];
  if (!review) return; // shouldn't happen — we only harvest while paused

  const updated: ItemReviewState = {
    reviewed: { ...review.reviewed },
    needsReReview: { ...review.needsReReview },
    generationOrder: [...review.generationOrder],
    partialResults: { ...review.partialResults },
    pausedSubStepId: review.pausedSubStepId,
    priorSubResults: review.priorSubResults,
  };
  for (const [itemId, result] of harvested) {
    if (!updated.generationOrder.includes(itemId)) {
      updated.generationOrder.push(itemId);
    }
    updated.partialResults[itemId] = result;
  }
  await storage.setItemReviewState(args.sessionId, args.stepId, updated);

  // Emit slot_item_ready for each harvested item so the client adds
  // them to its bottom-tab strip. The `total` field is informational
  // for these events — when the user actually approves and the
  // fanout re-runs, the next pause will carry the exact total from
  // the runner.
  for (const [itemId, result] of harvested) {
    const idx = updated.generationOrder.indexOf(itemId);
    args.sse.send({
      type: "slot_item_ready",
      slotId: args.slotId,
      stepId: args.stepId,
      subStepId: review.pausedSubStepId,
      itemId,
      itemIndex: idx >= 0 ? idx : updated.generationOrder.length - 1,
      total: updated.generationOrder.length,
      payload: result,
    });
  }

  // M14.7: refresh the top-panel partial slot now that harvested items
  // are in partialResults. The text for those items should appear in
  // the main artifact view immediately, without waiting for the user
  // to navigate to them.
  await emitPartialSlotForStep({
    sessionId: args.sessionId,
    stepId: args.stepId as StepId,
    sse: args.sse,
    storage,
  });
}

/** Abort all in-flight lookaheads for a session. Called on rollback,
 *  iteration during review:item (M14.6), or session destroy. */
export function abortLookaheads(sessionId: string): void {
  log.info("itemreview:lookahead", sessionId, "aborting all lookaheads");
  lookaheadStore.abortAll(sessionId);
}
