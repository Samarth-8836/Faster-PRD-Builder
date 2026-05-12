/**
 * M14 helpers for the per-item review lifecycle. Used by both the
 * generic stage runner and the PRD-specific stage wrappers so the
 * persistence + SSE emission for a paused fanout is consistent.
 */

import type { RunStepResult } from "@/lib/pipeline";
import type { SessionLifecycle } from "@/lib/pipeline/state";
import type { StepId } from "@/lib/pipeline/types";
import { type SSEWriter } from "@/lib/streaming";
import {
  getStorage,
  type IStorage,
  type ItemReviewState,
} from "@/lib/storage";

/** A `RunStepResult` narrowed to the paused variant. */
export type PausedRunStepResult = Extract<RunStepResult, { kind: "paused" }>;

/** Persist the paused-fanout state, emit `slot_item_ready` + `state`, and
 *  transition lifecycle to `review:item`. Caller returns immediately
 *  after invoking this — the request is done; the next user approve
 *  will resume. */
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
  await storage.setItemReviewState(
    args.sessionId,
    stepIdStr,
    itemReviewState
  );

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
