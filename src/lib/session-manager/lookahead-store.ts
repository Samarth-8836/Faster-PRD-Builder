/**
 * M14.5 — in-memory lookahead store. While a fanout substep is paused
 * for per-item review, the manager kicks off the LLM call for the next
 * item(s) in the background. Results land here (not in storage); the
 * NEXT /api/approve request harvests them, persists them to
 * itemReviewState, and emits slot_item_ready SSE.
 *
 * Tasks live in memory only — a reload mid-pause loses the
 * pre-computed result and the system regens on the next approve. The
 * lookahead is a latency optimization, not a correctness mechanism.
 *
 * Cleanup happens on:
 *   - successful take() — completed results are removed
 *   - abortAll(sessionId) — user iterates, rolls back, or session
 *     ends; in-flight LLM calls receive AbortSignal
 *   - abortForStep(sessionId, stepId) — when a step's items become
 *     stale (e.g., upstream change invalidates the per-item context)
 */

import { log } from "@/lib/logging";

export interface PendingTask {
  abortController: AbortController;
  promise: Promise<void>;
  itemId: string;
  stepId: string;
  subStepId?: string;
  status: "running" | "completed" | "failed" | "aborted";
  result?: unknown;
  error?: Error;
}

const store = new Map<string /* sessionId */, Map<string /* itemKey */, PendingTask>>();

function keyFor(stepId: string, subStepId: string | undefined, itemId: string): string {
  return `${stepId}::${subStepId ?? ""}::${itemId}`;
}

/** Start a background task for one item. The factory is called with an
 *  AbortSignal — when the task is aborted, the signal fires and any
 *  in-flight LLM call should bail out. */
export function kick(args: {
  sessionId: string;
  stepId: string;
  subStepId?: string;
  itemId: string;
  factory: (signal: AbortSignal) => Promise<unknown>;
}): void {
  const { sessionId, stepId, subStepId, itemId, factory } = args;
  const key = keyFor(stepId, subStepId, itemId);

  let bySession = store.get(sessionId);
  if (!bySession) {
    bySession = new Map();
    store.set(sessionId, bySession);
  }

  // If a task for this exact item is already running or completed,
  // don't kick a duplicate.
  const existing = bySession.get(key);
  if (existing && (existing.status === "running" || existing.status === "completed")) {
    log.trace("lookahead:kick", sessionId, "already pending/done — skipping", {
      stepId,
      subStepId,
      itemId,
      status: existing.status,
    });
    return;
  }

  const abortController = new AbortController();
  const task: PendingTask = {
    abortController,
    promise: Promise.resolve(),
    itemId,
    stepId,
    subStepId,
    status: "running",
  };
  bySession.set(key, task);

  log.info("lookahead:kick", sessionId, "starting background task", {
    stepId,
    subStepId,
    itemId,
  });

  task.promise = (async () => {
    const startTs = Date.now();
    try {
      const result = await factory(abortController.signal);
      // Re-check we weren't aborted by the time the promise resolves
      // (factories may catch and re-throw differently).
      if (abortController.signal.aborted) {
        task.status = "aborted";
        log.info("lookahead:kick", sessionId, "task aborted", {
          stepId,
          subStepId,
          itemId,
          elapsedMs: Date.now() - startTs,
        });
        return;
      }
      task.result = result;
      task.status = "completed";
      log.info("lookahead:kick", sessionId, "task completed", {
        stepId,
        subStepId,
        itemId,
        elapsedMs: Date.now() - startTs,
      });
    } catch (err) {
      if (abortController.signal.aborted) {
        task.status = "aborted";
        log.info("lookahead:kick", sessionId, "task aborted", {
          stepId,
          subStepId,
          itemId,
          elapsedMs: Date.now() - startTs,
        });
      } else {
        task.error = err instanceof Error ? err : new Error(String(err));
        task.status = "failed";
        log.warn(
          "lookahead:kick",
          sessionId,
          "task failed (soft) — will regen on approve",
          {
            stepId,
            subStepId,
            itemId,
            errMsg: task.error.message,
            elapsedMs: Date.now() - startTs,
          }
        );
      }
    }
  })();
}

/** Take and remove a single completed item's result. Returns null
 *  if the item isn't in the store, is still running, was aborted, or
 *  failed. */
export function take(args: {
  sessionId: string;
  stepId: string;
  subStepId?: string;
  itemId: string;
}): unknown | null {
  const { sessionId, stepId, subStepId, itemId } = args;
  const bySession = store.get(sessionId);
  if (!bySession) return null;
  const key = keyFor(stepId, subStepId, itemId);
  const task = bySession.get(key);
  if (!task || task.status !== "completed") return null;
  bySession.delete(key);
  if (bySession.size === 0) store.delete(sessionId);
  return task.result;
}

/** Take all completed items for a given step. Returns a map of
 *  itemId -> result. Tasks still running or failed are left in place. */
export function takeAllForStep(args: {
  sessionId: string;
  stepId: string;
}): Map<string, unknown> {
  const { sessionId, stepId } = args;
  const out = new Map<string, unknown>();
  const bySession = store.get(sessionId);
  if (!bySession) return out;
  for (const [key, task] of bySession) {
    if (task.stepId === stepId && task.status === "completed") {
      out.set(task.itemId, task.result);
      bySession.delete(key);
    }
  }
  if (bySession.size === 0) store.delete(sessionId);
  return out;
}

/** Abort every in-flight task for the session. Used on rollback,
 *  iteration, or session destroy. Tasks that have already completed
 *  are also dropped — their results are no longer relevant. */
export function abortAll(sessionId: string): void {
  const bySession = store.get(sessionId);
  if (!bySession) return;
  let aborted = 0;
  for (const task of bySession.values()) {
    if (task.status === "running") {
      task.abortController.abort();
      aborted += 1;
    }
  }
  log.info("lookahead:abortAll", sessionId, "aborting tasks", {
    runningCancelled: aborted,
    totalDropped: bySession.size,
  });
  store.delete(sessionId);
}

/** Abort tasks for a specific step (e.g., upstream change
 *  invalidated). Other steps' tasks are untouched. */
export function abortForStep(sessionId: string, stepId: string): void {
  const bySession = store.get(sessionId);
  if (!bySession) return;
  for (const [key, task] of bySession) {
    if (task.stepId === stepId) {
      if (task.status === "running") task.abortController.abort();
      bySession.delete(key);
    }
  }
  if (bySession.size === 0) store.delete(sessionId);
}

/** Test seam — count of pending tasks across the store. */
export function _debugPendingCount(): number {
  let n = 0;
  for (const m of store.values()) n += m.size;
  return n;
}
