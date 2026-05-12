/**
 * FanoutRunner — derive an iterable from upstream outputs, run a prompt
 * over each item with bounded concurrency, then reduce results into slot
 * payloads.
 *
 * M14: when `runner.itemReview === true`, the runner switches to a
 * sequential pause-on-item loop. After producing each item it returns a
 * `paused` result; the engine surfaces a `slot_item_ready` SSE event,
 * persists the partial results into `Session.itemReviewState`, and
 * transitions lifecycle to `review:item`. On approve, the engine
 * re-enters with `priorResults` populated and the loop picks up at the
 * next missing item.
 */

import { executeDAG } from "@/lib/dag";
import { log } from "@/lib/logging";
import { execute } from "@/lib/operations/executor";
import { getPrompt } from "@/lib/prompts";
import type { ModelRole } from "@/lib/llm/config";
import type {
  FanoutRunner,
  SlotPayload,
  StepContext,
} from "@/lib/pipeline/types";

export interface FanoutRunArgs {
  runner: FanoutRunner;
  ctx: StepContext;
  signal?: AbortSignal;
  onProgress?: (
    itemId: string,
    status: "started" | "completed" | "failed",
    note?: string
  ) => void;
  /** When set, regenerate only the matching item id (sub-target case).
   *  The other items reuse the previous results passed via `priorResults`. */
  onlyItemId?: string;
  /** Prior parsed results keyed by itemId. Two semantics depending on
   *  the mode:
   *   - With `onlyItemId` set (single-item regen): unchanged items reuse
   *     these values without re-running.
   *   - With `runner.itemReview === true` (M14 pause-on-item): the
   *     runner skips items present in this map and resumes at the next
   *     missing one. */
  priorResults?: Record<string, unknown>;
  /** Pipeline-step's modelRole (forwarded from engine.runStep). */
  role?: ModelRole;
}

/** Discriminated result. The engine bridges these into either slot
 *  persistence (completed) or a `review:item` lifecycle transition
 *  (paused). */
export type FanoutResult =
  | { kind: "completed"; slots: Record<string, SlotPayload> }
  | {
      kind: "paused";
      itemId: string;
      itemIndex: number;
      total: number;
      /** All completed item results keyed by itemId, including the
       *  item that just finished. Engine writes this to
       *  `itemReviewState[stepId].partialResults` and threads it back
       *  in via `priorResults` on resume. */
      partialResults: Record<string, unknown>;
      /** itemIds in stable generation order (the items() output's
       *  index order). Engine writes this to
       *  `itemReviewState[stepId].generationOrder` for the UI to
       *  render bottom-tabs. */
      generationOrder: string[];
    };

export async function runFanout(args: FanoutRunArgs): Promise<FanoutResult> {
  const { runner, ctx, signal, onProgress, onlyItemId, priorResults, role } = args;
  const prompt = getPrompt(runner.prompt);
  const fewShot = prompt.fewShot ?? [];

  const items = runner.items(ctx);
  const itemIds = items.map((item, idx) => runner.itemId(item, idx));

  // M14: itemReview path. Only enabled when no single-item regen target
  // is set — `onlyItemId` short-circuits to the existing concurrent path
  // since impact analyzers (M14.6) explicitly target one item.
  if (runner.itemReview && !onlyItemId) {
    return runItemReviewLoop({
      runner,
      ctx,
      items,
      itemIds,
      prompt,
      fewShot,
      signal,
      onProgress,
      priorResults,
      role,
    });
  }

  const concurrency = runner.concurrency ?? 1;

  const nodes = items.map((item, idx) => {
    const id = itemIds[idx]!;
    return {
      id,
      run: async (): Promise<unknown> => {
        if (onlyItemId && id !== onlyItemId) {
          // Reuse prior result if available; else still run (defensive).
          const prior = priorResults?.[id];
          if (prior !== undefined) return prior;
        }
        onProgress?.(id, "started");
        try {
          const userMessage = runner.buildUserMessage(ctx, item, idx);
          const { value } = await execute({
            system: prompt.system,
            messages: [
              ...fewShot.flatMap((ex) => [
                { role: "user" as const, content: ex.user },
                { role: "assistant" as const, content: ex.assistant },
              ]),
              { role: "user" as const, content: userMessage },
            ],
            parser: runner.parser,
            correctiveHint: prompt.correctiveHint,
            signal,
            role,
            maxAttempts: runner.maxAttempts ?? 2,
          });
          onProgress?.(id, "completed");
          return value;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          onProgress?.(id, "failed", msg);
          throw err;
        }
      },
    };
  });

  const results = await executeDAG(nodes, { concurrency, signal });
  const ordered: unknown[] = [];
  for (const id of itemIds) {
    const r = results.get(id);
    if (!r || r.status !== "completed") {
      throw new Error(
        `Fanout item "${id}" did not complete (status: ${r?.status ?? "missing"})`
      );
    }
    ordered.push(r.value);
  }

  return { kind: "completed", slots: runner.reduce(items, ordered, ctx) };
}

interface ItemReviewLoopArgs {
  runner: FanoutRunner;
  ctx: StepContext;
  items: readonly unknown[];
  itemIds: string[];
  prompt: ReturnType<typeof getPrompt>;
  fewShot: readonly { user: string; assistant: string }[];
  signal?: AbortSignal;
  onProgress?: FanoutRunArgs["onProgress"];
  priorResults?: Record<string, unknown>;
  role?: ModelRole;
}

async function runItemReviewLoop(
  args: ItemReviewLoopArgs
): Promise<FanoutResult> {
  const {
    runner,
    ctx,
    items,
    itemIds,
    prompt,
    fewShot,
    signal,
    onProgress,
    priorResults,
    role,
  } = args;

  const partialResults: Record<string, unknown> = { ...(priorResults ?? {}) };
  const reviewedItems = ctx.reviewedItems ?? {};
  const generationOrder = [...itemIds];

  log.info(
    "runner:fanout",
    ctx.sessionId,
    "entering itemReview loop",
    {
      totalItems: items.length,
      priorCount: Object.keys(priorResults ?? {}).length,
      reviewedCount: Object.keys(reviewedItems).filter((k) => reviewedItems[k]).length,
      itemIds,
    }
  );

  for (let i = 0; i < items.length; i++) {
    const id = itemIds[i]!;

    // Skip items that are both generated AND reviewed — they're behind us.
    if (partialResults[id] !== undefined && reviewedItems[id]) {
      log.trace(
        "runner:fanout",
        ctx.sessionId,
        "skipping reviewed item",
        { itemId: id, itemIndex: i }
      );
      continue;
    }

    // Generate if not already in partialResults (a harvested-from-lookahead
    // item may already be present — reuse it instead of re-generating).
    if (partialResults[id] === undefined) {
      log.info(
        "runner:fanout",
        ctx.sessionId,
        "generating item",
        { itemId: id, itemIndex: i, total: items.length }
      );
      onProgress?.(id, "started");
      try {
        const userMessage = runner.buildUserMessage(ctx, items[i], i);
        const { value } = await execute({
          system: prompt.system,
          messages: [
            ...fewShot.flatMap((ex) => [
              { role: "user" as const, content: ex.user },
              { role: "assistant" as const, content: ex.assistant },
            ]),
            { role: "user" as const, content: userMessage },
          ],
          parser: runner.parser,
          correctiveHint: prompt.correctiveHint,
          signal,
          role,
          maxAttempts: runner.maxAttempts ?? 2,
        });
        partialResults[id] = value;
        onProgress?.(id, "completed");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        onProgress?.(id, "failed", msg);
        throw err;
      }
    }

    // Pause for review. M14.7: pause on every item until the user marks
    // it reviewed — even if it was harvested from lookahead (already in
    // partialResults). Previously the loop silently continued past
    // already-done items, letting harvested items bypass the foreground
    // review cycle and silently finalize the step.
    log.info(
      "runner:fanout",
      ctx.sessionId,
      "pausing for review",
      { itemId: id, itemIndex: i, total: items.length }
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

  // All items generated AND reviewed — finalize.
  log.info(
    "runner:fanout",
    ctx.sessionId,
    "all items generated + reviewed — finalizing",
    { totalItems: items.length }
  );
  const ordered = itemIds.map((id) => partialResults[id]);
  return { kind: "completed", slots: runner.reduce(items, ordered, ctx) };
}
