/**
 * ComposeRunner — sequential substeps with shared `subResults` accumulator,
 * then a final reduce into slot payloads. Each substep can be a single
 * prompt or a fanout.
 *
 * M14: when a fanout substep declares `itemReview: true`, the substep
 * pauses after each item and the compose runner bubbles a paused result
 * up to the engine. On resume, the engine threads the prior substep
 * results back via `ctx.subResults` and the partial fanout results via
 * `ctx.priorResults`; substeps already in `ctx.subResults` are skipped
 * and the paused fanout substep picks up at the next missing item.
 */

import { executeDAG } from "@/lib/dag";
import { log } from "@/lib/logging";
import { execute } from "@/lib/operations/executor";
import { getPrompt } from "@/lib/prompts";
import type { ModelRole } from "@/lib/llm/config";
import type {
  ComposeFanoutSubstep,
  ComposeRunner,
  ComposeSubstep,
  SlotPayload,
  StepContext,
} from "@/lib/pipeline/types";

export interface ComposeRunArgs {
  runner: ComposeRunner;
  ctx: StepContext;
  signal?: AbortSignal;
  onSubstep?: (
    substepId: string,
    status: "started" | "completed" | "skipped" | "failed",
    note?: string
  ) => void;
  onFanoutItem?: (
    substepId: string,
    itemId: string,
    status: "started" | "completed" | "failed",
    note?: string
  ) => void;
  /** M14.8: streaming-token callback for substeps that declare
   *  `streamingSlotId`. The caller (stage runner) wires this to an
   *  SSE `slot_delta` emission so the user sees the substep's output
   *  building progressively in the target slot's top-panel view. */
  onSubstepDelta?: (slotId: string, text: string) => void;
  /** Pipeline-step's modelRole (forwarded from engine.runStep). */
  role?: ModelRole;
}

/** Discriminated result so the engine can either persist completed slots
 *  or transition to `review:item`. */
export type ComposeResult =
  | { kind: "completed"; slots: Record<string, SlotPayload> }
  | {
      kind: "paused";
      subStepId: string;
      itemId: string;
      itemIndex: number;
      total: number;
      partialResults: Record<string, unknown>;
      generationOrder: string[];
      /** subResults of substeps completed BEFORE the paused one. The
       *  engine writes this into `itemReviewState[stepId].priorSubResults`
       *  and threads it back via `ctx.subResults` on resume. */
      priorSubResults: Record<string, unknown>;
    };

export async function runCompose(args: ComposeRunArgs): Promise<ComposeResult> {
  const { runner, ctx, signal, onSubstep, onFanoutItem, onSubstepDelta, role } =
    args;
  const subResults: Record<string, unknown> = { ...(ctx.subResults ?? {}) };

  for (const substep of runner.substeps) {
    // Resume case: substep already has a parsed result from a prior
    // request (engine threaded `priorSubResults` back in via ctx.subResults).
    if (subResults[substep.id] !== undefined) {
      log.trace(
        "runner:compose",
        ctx.sessionId,
        "substep already in subResults — skipping",
        { substepId: substep.id }
      );
      onSubstep?.(substep.id, "skipped");
      continue;
    }

    if (substep.kind === "single" && substep.skipIf?.(subResults, ctx)) {
      log.info(
        "runner:compose",
        ctx.sessionId,
        "substep skipIf=true — skipping",
        { substepId: substep.id }
      );
      onSubstep?.(substep.id, "skipped");
      continue;
    }

    log.info("runner:compose", ctx.sessionId, "substep starting", {
      substepId: substep.id,
      substepKind: substep.kind,
      itemReview: substep.kind === "fanout" ? !!substep.itemReview : undefined,
    });

    onSubstep?.(substep.id, "started");
    try {
      // Fanout substep with itemReview: pause-on-item path.
      if (substep.kind === "fanout" && substep.itemReview) {
        const result = await runItemReviewSubstep(substep, ctx, subResults, {
          signal,
          role,
          onFanoutItem: (itemId, status, note) =>
            onFanoutItem?.(substep.id, itemId, status, note),
        });
        if (result.kind === "paused") {
          log.info(
            "runner:compose",
            ctx.sessionId,
            "substep paused at item",
            {
              substepId: substep.id,
              itemId: result.itemId,
              itemIndex: result.itemIndex,
              total: result.total,
            }
          );
          // Note: do NOT mark the substep as completed; it isn't.
          return {
            kind: "paused",
            subStepId: substep.id,
            itemId: result.itemId,
            itemIndex: result.itemIndex,
            total: result.total,
            partialResults: result.partialResults,
            generationOrder: result.generationOrder,
            priorSubResults: { ...subResults },
          };
        }
        subResults[substep.id] = result.value;
        log.info(
          "runner:compose",
          ctx.sessionId,
          "itemReview substep completed (all items reviewed)",
          { substepId: substep.id }
        );
        onSubstep?.(substep.id, "completed");
        continue;
      }

      // Existing path: single or non-itemReview fanout.
      const value = await runSubstep(substep, ctx, subResults, {
        signal,
        role,
        onFanoutItem: (itemId, status, note) =>
          onFanoutItem?.(substep.id, itemId, status, note),
        onSubstepDelta,
      });
      subResults[substep.id] = value;
      log.info(
        "runner:compose",
        ctx.sessionId,
        "substep completed",
        { substepId: substep.id }
      );
      onSubstep?.(substep.id, "completed");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(
        "runner:compose",
        ctx.sessionId,
        "substep failed",
        { substepId: substep.id },
        err
      );
      onSubstep?.(substep.id, "failed", msg);
      throw err;
    }
  }

  return {
    kind: "completed",
    slots: runner.reduce(subResults, { ...ctx, subResults }),
  };
}

async function runSubstep(
  substep: ComposeSubstep,
  ctx: StepContext,
  subResults: Record<string, unknown>,
  opts: {
    signal?: AbortSignal;
    role?: ModelRole;
    onFanoutItem?: (
      itemId: string,
      status: "started" | "completed" | "failed",
      note?: string
    ) => void;
    onSubstepDelta?: (slotId: string, text: string) => void;
  }
): Promise<unknown> {
  const prompt = getPrompt(substep.prompt);
  const fewShot = prompt.fewShot ?? [];

  if (substep.kind === "single") {
    const userMessage = substep.buildUserMessage(ctx, subResults);
    // M14.8: when the substep declares streamingSlotId, route LLM
    // tokens to the configured slot via the onSubstepDelta callback so
    // the caller can emit slot_delta SSE events.
    const streamingSlotId = substep.streamingSlotId;
    const { value } = await execute({
      system: prompt.system,
      messages: [
        ...fewShot.flatMap((ex) => [
          { role: "user" as const, content: ex.user },
          { role: "assistant" as const, content: ex.assistant },
        ]),
        { role: "user" as const, content: userMessage },
      ],
      parser: substep.parser,
      correctiveHint: prompt.correctiveHint,
      signal: opts.signal,
      role: opts.role,
      maxAttempts: substep.maxAttempts ?? 2,
      onDelta:
        streamingSlotId && opts.onSubstepDelta
          ? (delta, ctxDelta) => {
              // Only emit deltas on the first attempt — corrective
              // retries would otherwise stream duplicate text.
              if (ctxDelta.attempt === 1) {
                opts.onSubstepDelta!(String(streamingSlotId), delta);
              }
            }
          : undefined,
    });
    return value;
  }

  // fanout substep (no itemReview path — that branch is handled in the
  // outer loop so it can return a paused ComposeResult).
  const items = substep.items(ctx, subResults);
  const itemIds = items.map((item, idx) => substep.itemId(item, idx));
  const concurrency = substep.concurrency ?? 1;

  // Honor cascade narrowing: when ctx.target identifies a single item,
  // re-run only that item and reuse ctx.priorResults for the rest.
  const onlyItemId = ctx.target;
  const priorResults = ctx.priorResults;

  const nodes = items.map((item, idx) => {
    const id = itemIds[idx]!;
    return {
      id,
      run: async (): Promise<unknown> => {
        if (onlyItemId && id !== onlyItemId) {
          const prior = priorResults?.[id];
          if (prior !== undefined) return prior;
        }
        opts.onFanoutItem?.(id, "started");
        try {
          const userMessage = substep.buildUserMessage(
            ctx,
            subResults,
            item,
            idx
          );
          const { value } = await execute({
            system: prompt.system,
            messages: [
              ...fewShot.flatMap((ex) => [
                { role: "user" as const, content: ex.user },
                { role: "assistant" as const, content: ex.assistant },
              ]),
              { role: "user" as const, content: userMessage },
            ],
            parser: substep.parser,
            correctiveHint: prompt.correctiveHint,
            signal: opts.signal,
            maxAttempts: substep.maxAttempts ?? 2,
          });
          opts.onFanoutItem?.(id, "completed");
          return value;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          opts.onFanoutItem?.(id, "failed", msg);
          throw err;
        }
      },
    };
  });

  const results = await executeDAG(nodes, {
    concurrency,
    signal: opts.signal,
  });
  const ordered: unknown[] = [];
  for (const id of itemIds) {
    const r = results.get(id);
    if (!r || r.status !== "completed") {
      throw new Error(
        `Compose-fanout item "${id}" did not complete (status: ${r?.status ?? "missing"})`
      );
    }
    ordered.push(r.value);
  }
  return substep.reduce(items, ordered);
}

/** Result of an itemReview-mode fanout substep — either fully completed
 *  (returns the substep's reduced value) or paused mid-walk. */
type ItemReviewSubstepResult =
  | { kind: "completed"; value: unknown }
  | {
      kind: "paused";
      itemId: string;
      itemIndex: number;
      total: number;
      partialResults: Record<string, unknown>;
      generationOrder: string[];
    };

/** M14.5: run a single item of a compose-fanout substep, return the
 *  parsed value. Used by the lookahead-store background task — given
 *  a paused fanout, the manager kicks off these for the next item(s)
 *  so they're ready when the user clicks Mark reviewed → next.
 *
 *  Behaviorally identical to one iteration of the runItemReviewSubstep
 *  loop, but exposed standalone so the lookahead path doesn't need to
 *  invoke the whole fanout machinery just to compute one item. */
export async function runOneComposeFanoutItem(args: {
  substep: ComposeFanoutSubstep;
  ctx: StepContext;
  subResults: Record<string, unknown>;
  item: unknown;
  index: number;
  signal?: AbortSignal;
  role?: ModelRole;
}): Promise<unknown> {
  const { substep, ctx, subResults, item, index, signal, role } = args;
  const prompt = getPrompt(substep.prompt);
  const fewShot = prompt.fewShot ?? [];
  const userMessage = substep.buildUserMessage(ctx, subResults, item, index);
  const { value } = await execute({
    system: prompt.system,
    messages: [
      ...fewShot.flatMap((ex) => [
        { role: "user" as const, content: ex.user },
        { role: "assistant" as const, content: ex.assistant },
      ]),
      { role: "user" as const, content: userMessage },
    ],
    parser: substep.parser,
    correctiveHint: prompt.correctiveHint,
    signal,
    role,
    maxAttempts: substep.maxAttempts ?? 2,
  });
  return value;
}

async function runItemReviewSubstep(
  substep: ComposeFanoutSubstep,
  ctx: StepContext,
  subResults: Record<string, unknown>,
  opts: {
    signal?: AbortSignal;
    role?: ModelRole;
    onFanoutItem?: (
      itemId: string,
      status: "started" | "completed" | "failed",
      note?: string
    ) => void;
  }
): Promise<ItemReviewSubstepResult> {
  const prompt = getPrompt(substep.prompt);
  const fewShot = prompt.fewShot ?? [];

  const items = substep.items(ctx, subResults);
  const itemIds = items.map((item, idx) => substep.itemId(item, idx));

  // Resume: ctx.priorResults carries items already done from the prior
  // pause point. New items merge in until we pause again or finish.
  const partialResults: Record<string, unknown> = { ...(ctx.priorResults ?? {}) };
  const reviewedItems = ctx.reviewedItems ?? {};
  const generationOrder = [...itemIds];

  log.info(
    "runner:compose:itemReview",
    ctx.sessionId,
    "entering itemReview substep loop",
    {
      substepId: substep.id,
      totalItems: items.length,
      priorCount: Object.keys(ctx.priorResults ?? {}).length,
      reviewedCount: Object.keys(reviewedItems).filter((k) => reviewedItems[k]).length,
      itemIds,
    }
  );

  for (let i = 0; i < items.length; i++) {
    const id = itemIds[i]!;

    // Skip items that are both generated AND reviewed — they're behind us.
    if (partialResults[id] !== undefined && reviewedItems[id]) {
      log.trace(
        "runner:compose:itemReview",
        ctx.sessionId,
        "skipping reviewed item",
        { substepId: substep.id, itemId: id, itemIndex: i }
      );
      continue;
    }

    // Generate only if not already in partialResults. Harvested-from-
    // lookahead items are already populated — reuse them, no LLM call.
    if (partialResults[id] === undefined) {
      log.info(
        "runner:compose:itemReview",
        ctx.sessionId,
        "generating item",
        { substepId: substep.id, itemId: id, itemIndex: i, total: items.length }
      );
      opts.onFanoutItem?.(id, "started");
      try {
        const userMessage = substep.buildUserMessage(
          ctx,
          subResults,
          items[i],
          i
        );
        const { value } = await execute({
          system: prompt.system,
          messages: [
            ...fewShot.flatMap((ex) => [
              { role: "user" as const, content: ex.user },
              { role: "assistant" as const, content: ex.assistant },
            ]),
            { role: "user" as const, content: userMessage },
          ],
          parser: substep.parser,
          correctiveHint: prompt.correctiveHint,
          signal: opts.signal,
          role: opts.role,
          maxAttempts: substep.maxAttempts ?? 2,
        });
        partialResults[id] = value;
        opts.onFanoutItem?.(id, "completed");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        opts.onFanoutItem?.(id, "failed", msg);
        throw err;
      }
    }

    // M14.7: pause on every item until the user marks it reviewed —
    // even harvested-from-lookahead items must go through the foreground
    // review cycle, otherwise the runner would silently finalize the
    // step with unreviewed items in partialResults.
    log.info(
      "runner:compose:itemReview",
      ctx.sessionId,
      "pausing for review",
      { substepId: substep.id, itemId: id, itemIndex: i, total: items.length }
    );
    return {
      kind: "paused",
      itemId: id,
      itemIndex: i,
      total: items.length,
      partialResults,
      generationOrder,
    };
  }

  // All items generated AND reviewed — reduce to the substep's value.
  log.info(
    "runner:compose:itemReview",
    ctx.sessionId,
    "all items generated + reviewed — reducing substep",
    { substepId: substep.id, totalItems: items.length }
  );
  const ordered = itemIds.map((id) => partialResults[id]);
  return { kind: "completed", value: substep.reduce(items, ordered) };
}
