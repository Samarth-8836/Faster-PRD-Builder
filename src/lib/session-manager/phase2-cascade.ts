/**
 * Phase 2 review cascade dispatcher (M11 — slot-keyed).
 *
 * The review-chat classifier emits a `firstImpactStepId` (and optional
 * `firstImpactItemId` for fanout sub-targets). This module dispatches:
 *
 *   - workflow         → rewind: clear screen + wireframe slots, re-run workflow stage
 *   - screen           → rewind: clear wireframe slots, re-run screen stage
 *   - wireframeData    → patch in place: regen sample data, swap data.js
 *                        inside the existing fileset, preserve HTML files
 *   - wireframeHtml    → with itemId: regen one fanout item, patch fileset;
 *                        without itemId: clear wireframe slots, re-run wireframe stage
 *
 * The "system note" non-applicable cells (e.g. data_only at workflow_review
 * before the wireframe slot exists) fall out automatically — when a patch
 * target doesn't exist yet, we emit a note instead of running anything.
 */

import { fireDiffSummary, formatDataJs } from "@/lib/operations";
import { PipelineEngine } from "@/lib/pipeline";
import {
  PRD_PIPELINE,
  PRD_SLOT_IDS,
  PRD_STEP_IDS,
} from "@/lib/pipeline/configs/prd-builder";
import { log } from "@/lib/logging";
import type { IStorage } from "@/lib/storage";

const SLOT_LABEL: Record<string, string> = Object.fromEntries(
  PRD_PIPELINE.slots.map((s) => [String(s.id), s.label] as const)
);
import { requireFileset, requireJson } from "@/lib/pipeline/slots";
import type { SessionLifecycle } from "@/lib/pipeline/state";
import { type SSEWriter } from "@/lib/streaming";
import { getStorage, type Session } from "@/lib/storage";
import { runScreenStage } from "./screen-stage";
import { runWireframeStage } from "./wireframe-stage";
import { runWorkflowStage } from "./workflow-stage";

export interface RunPhase2CascadeInput {
  session: Session;
  sse: SSEWriter;
  signal?: AbortSignal;
  /** The step id the model picked as the first-impact step. */
  firstImpactStepId: string;
  /** Optional fanout sub-target (e.g. one screen id within wireframeHtml). */
  firstImpactItemId?: string;
  description: string;
  /** Lifecycle state the user was in when they sent the message. The
   *  dispatcher uses it to pick the right errorRollbackState for the
   *  underlying stage runner. */
  state: SessionLifecycle;
}

const engine = new PipelineEngine(PRD_PIPELINE);

/**
 * Builds the "this change isn't applicable here" note. Always includes
 * the rollback suggestion so users who have a Phase-1-level change
 * (new persona, new entity, etc.) misrouted as a Phase-2 change still
 * get a path forward, even if the conversation classifier + drift
 * checker both miss it.
 */
function NOT_APPLICABLE_NOTE(prefix: string): string {
  return `${prefix}. Click Approve to walk forward through the stages, then ask again. If this is actually a contract change (new persona, new entity, new boundary, or a goal-statement change), click "Roll back to Phase 1" instead — those edits live in Phase 1.`;
}

export async function runPhase2Cascade(
  input: RunPhase2CascadeInput
): Promise<void> {
  const { firstImpactStepId } = input;
  log.info("cascade:prd", input.session.id, "dispatching", {
    firstImpactStepId,
    firstImpactItemId: input.firstImpactItemId,
    fromState: input.state.kind,
    fromStep: "stepId" in input.state ? String(input.state.stepId) : undefined,
  });

  switch (firstImpactStepId) {
    case PRD_STEP_IDS.workflow:
      return runWorkflowImpact(input);
    case PRD_STEP_IDS.screen:
      return runScreenImpact(input);
    case PRD_STEP_IDS.wireframeData:
      return runWireframeDataImpact(input);
    case PRD_STEP_IDS.wireframeHtml:
      return runWireframeHtmlImpact(input);
    default:
      log.warn(
        "cascade:prd",
        input.session.id,
        "unknown firstImpactStepId — skipping",
        { firstImpactStepId }
      );
      input.sse.send({
        type: "progress",
        op: "phase2.cascade",
        status: "completed",
        note: `Cascade not applicable: unknown first-impact step "${firstImpactStepId}"`,
      });
  }
}

function isReviewOf(state: SessionLifecycle, stepId: string): boolean {
  return state.kind === "review" && state.stepId === stepId;
}

/**
 * M14.10: When a cascade clears a slot, any itemReviewState whose step
 * produces that slot is now stale — its partialResults reflect the OLD
 * version of the slot's upstream inputs. If we leave it in place, the
 * downstream step's fanout will see the items in partialResults +
 * marked reviewed and skip regeneration entirely. The slot gets
 * re-reduced from stale per-item results and the user's change is
 * silently dropped.
 *
 * This helper clears itemReviewState for every step in PRD_PIPELINE
 * whose `produces[0]` is in `clearedSlotIds`. We do it BEFORE the
 * downstream stage re-runs so the fanout starts fresh.
 *
 * Without this, the M14.9b screen→wireframe auto-chain fed back the
 * old per-screen HTMLs even after the user iterated Screen Inventory.
 */
async function clearItemReviewForClearedSlots(args: {
  sessionId: string;
  storage: IStorage;
  clearedSlotIds: readonly string[];
}): Promise<void> {
  const cleared = new Set(args.clearedSlotIds);
  for (const step of PRD_PIPELINE.steps) {
    const produces0 = String(step.produces[0]);
    if (!cleared.has(produces0)) continue;
    log.info(
      "cascade:prd",
      args.sessionId,
      "clearing stale itemReviewState",
      { stepId: String(step.id), reason: `${produces0}-cleared` }
    );
    await args.storage.setItemReviewState(
      args.sessionId,
      String(step.id),
      null
    );
  }
}

// ---------------------------------------------------------------------------
// workflow → rewind: clear all stale downstream, re-run workflow stage
// ---------------------------------------------------------------------------

async function runWorkflowImpact(input: RunPhase2CascadeInput): Promise<void> {
  const { session, sse, signal, description, state } = input;
  const storage = getStorage();

  sse.send({
    type: "progress",
    op: "phase2.cascade",
    status: "started",
    note: isReviewOf(state, PRD_STEP_IDS.workflow)
      ? "Updating workflows to reflect the change"
      : "Rewinding to the Workflow stage; you'll re-approve downstream stages after",
  });

  // Move both the directly-edited slot (workflow) and its downstream
  // slots into regenContext. Each entry is cleared from `slots` and
  // cached for the regen step's `priorOutputs`. Workflow itself is
  // included so the model can preserve prior workflows where compatible
  // and only evolve what the change demands. Downstream slots feed the
  // next-stage regen after the user approves.
  const workflowCleared = [
    PRD_SLOT_IDS.workflowMap,
    PRD_SLOT_IDS.screenInventory,
    PRD_SLOT_IDS.wireframeFiles,
    PRD_SLOT_IDS.wireframeData,
  ];
  for (const slotId of workflowCleared) {
    if (session.slots[slotId]) {
      await storage.markSlotForRegen(session.id, slotId);
      sse.send({ type: "slot_cleared", slotId });
    }
  }
  // M14.10: any itemReviewState whose step produces one of these slots
  // is now stale — clear it so the downstream fanout regenerates items
  // instead of reusing stale partialResults.
  await clearItemReviewForClearedSlots({
    sessionId: session.id,
    storage,
    clearedSlotIds: workflowCleared,
  });
  // Refresh in-memory session so runWorkflowStage sees the updated
  // `slots` (workflow cleared) and `regenContext` (priors cached).
  const refreshed = (await storage.getSession(session.id))!;

  await runWorkflowStage({
    session: refreshed,
    sse,
    signal,
    feedback: description,
    errorRollbackState: state,
  });
}

// ---------------------------------------------------------------------------
// screen → rewind: clear stale wireframe, re-run screen stage
// ---------------------------------------------------------------------------

async function runScreenImpact(input: RunPhase2CascadeInput): Promise<void> {
  const { session, sse, signal, description, state } = input;
  const storage = getStorage();

  if (isReviewOf(state, PRD_STEP_IDS.workflow)) {
    sse.send({
      type: "progress",
      op: "phase2.cascade",
      status: "completed",
      note: NOT_APPLICABLE_NOTE(
        "Screen tweaks apply once the screen list is generated"
      ),
    });
    return;
  }

  sse.send({
    type: "progress",
    op: "phase2.cascade",
    status: "started",
    note: isReviewOf(state, PRD_STEP_IDS.screen)
      ? "Updating screens to reflect the change"
      : "Rewinding to the Screen stage; you'll re-approve the wireframe after",
  });

  const screenCleared = [
    PRD_SLOT_IDS.screenInventory,
    PRD_SLOT_IDS.wireframeFiles,
    PRD_SLOT_IDS.wireframeData,
  ];
  for (const slotId of screenCleared) {
    if (session.slots[slotId]) {
      await storage.markSlotForRegen(session.id, slotId);
      sse.send({ type: "slot_cleared", slotId });
    }
  }
  // M14.10: clear stale itemReviewState for wireframeHtml (produces
  // wireframeFiles) so the screens fanout regenerates per-screen HTML
  // against the new Screen Inventory rather than reusing stale ones.
  await clearItemReviewForClearedSlots({
    sessionId: session.id,
    storage,
    clearedSlotIds: screenCleared,
  });
  const refreshed = (await storage.getSession(session.id))!;

  await runScreenStage({
    session: refreshed,
    sse,
    signal,
    feedback: description,
    errorRollbackState: state,
  });
}

// ---------------------------------------------------------------------------
// wireframeData → patch in place: regen sample data, swap data.js inside
// the existing fileset, preserve HTML files. Stay at review:wireframeHtml.
// ---------------------------------------------------------------------------

async function runWireframeDataImpact(
  input: RunPhase2CascadeInput
): Promise<void> {
  const { session, sse, signal, description } = input;
  const storage = getStorage();

  const existingFiles = session.slots[PRD_SLOT_IDS.wireframeFiles];
  if (!existingFiles || existingFiles.kind !== "fileset") {
    sse.send({
      type: "progress",
      op: "phase2.cascade",
      status: "completed",
      note: NOT_APPLICABLE_NOTE(
        "Sample-data tweaks take effect once the wireframe is generated"
      ),
    });
    return;
  }

  sse.send({
    type: "progress",
    op: "phase2.cascade",
    status: "started",
    note: "Regenerating sample data — screen HTML will be preserved",
  });

  const dataResult = await engine.runStep({
    stepId: PRD_STEP_IDS.wireframeData,
    sessionId: session.id,
    inputs: session.slots,
    feedback: description,
    signal,
  });
  if (dataResult.kind !== "completed") {
    throw new Error(
      "wireframeData cascade returned unexpected paused — single runners can't pause"
    );
  }
  const dataPayload = requireJson(dataResult.outputs, PRD_SLOT_IDS.wireframeData);
  const data = dataPayload.data as Record<string, unknown>;

  // Persist the new data slot.
  const beforeData = session.slots[PRD_SLOT_IDS.wireframeData];
  const afterData = await storage.setSlot(
    session.id,
    PRD_SLOT_IDS.wireframeData,
    dataPayload
  );
  sse.send({
    type: "slot",
    slotId: PRD_SLOT_IDS.wireframeData,
    payload: afterData.slots[PRD_SLOT_IDS.wireframeData]!,
  });
  fireDiffSummary({
    sessionId: session.id,
    slotId: PRD_SLOT_IDS.wireframeData,
    slotLabel: SLOT_LABEL[PRD_SLOT_IDS.wireframeData] ?? "Sample Data",
    before: beforeData,
    after: afterData.slots[PRD_SLOT_IDS.wireframeData]!,
  });
  sse.send({
    type: "progress",
    op: "phase2.dummy_data",
    status: "completed",
    note: `Sample data refreshed (${Object.keys(data).length} entities)`,
  });

  // Patch data.js inside the fileset.
  const beforeFiles = existingFiles;
  const nextFiles: Record<string, string> = {
    ...existingFiles.files,
    "data.js": formatDataJs(data),
  };
  const updated = await storage.setSlot(
    session.id,
    PRD_SLOT_IDS.wireframeFiles,
    {
      kind: "fileset",
      files: nextFiles,
      version: 0,
    }
  );
  const newFiles = requireFileset(updated.slots, PRD_SLOT_IDS.wireframeFiles);
  sse.send({
    type: "slot",
    slotId: PRD_SLOT_IDS.wireframeFiles,
    payload: newFiles,
  });
  fireDiffSummary({
    sessionId: session.id,
    slotId: PRD_SLOT_IDS.wireframeFiles,
    slotLabel: SLOT_LABEL[PRD_SLOT_IDS.wireframeFiles] ?? "Wireframe",
    before: beforeFiles,
    after: newFiles,
  });
  sse.send({
    type: "progress",
    op: "phase2.cascade",
    status: "completed",
    note: "Sample data updated — reload the wireframe to see the new content",
  });
}

// ---------------------------------------------------------------------------
// wireframeHtml →
//   with itemId: regen one fanout item, patch the matching <id>.html in
//   the existing fileset.
//   without itemId: clear wireframe slots, re-run wireframe stage from scratch.
// ---------------------------------------------------------------------------

async function runWireframeHtmlImpact(
  input: RunPhase2CascadeInput
): Promise<void> {
  const { session, sse, signal, description, firstImpactItemId } = input;
  const storage = getStorage();

  const existingFiles = session.slots[PRD_SLOT_IDS.wireframeFiles];
  if (!existingFiles || existingFiles.kind !== "fileset") {
    sse.send({
      type: "progress",
      op: "phase2.cascade",
      status: "completed",
      note: NOT_APPLICABLE_NOTE(
        "Wireframe tweaks apply once the wireframe is generated"
      ),
    });
    return;
  }

  // Without an item id, regenerate every screen HTML by re-running the
  // wireframe stage from scratch.
  if (!firstImpactItemId) {
    await storage.clearSlot(session.id, PRD_SLOT_IDS.wireframeFiles);
    sse.send({ type: "slot_cleared", slotId: PRD_SLOT_IDS.wireframeFiles });
    if (session.slots[PRD_SLOT_IDS.wireframeData]) {
      await storage.clearSlot(session.id, PRD_SLOT_IDS.wireframeData);
      sse.send({ type: "slot_cleared", slotId: PRD_SLOT_IDS.wireframeData });
    }
    // M14.10: clear stale wireframeHtml.screens itemReviewState so the
    // fanout regenerates against the change instead of reusing the old
    // per-screen HTMLs (which would silently swallow the user's edit).
    await clearItemReviewForClearedSlots({
      sessionId: session.id,
      storage,
      clearedSlotIds: [PRD_SLOT_IDS.wireframeFiles, PRD_SLOT_IDS.wireframeData],
    });
    await runWireframeStage({ session, sse, signal });
    return;
  }

  // Single-item regen — patch one screen HTML in place.
  const allHtml = existingFiles.files;
  const targetFile = `${firstImpactItemId}.html`;
  if (!(targetFile in allHtml)) {
    sse.send({
      type: "progress",
      op: "phase2.cascade",
      status: "completed",
      note: `No screen "${firstImpactItemId}" found in the wireframe; the change couldn't be applied.`,
    });
    return;
  }

  sse.send({
    type: "progress",
    op: "phase2.cascade",
    status: "started",
    note: `Regenerating the ${firstImpactItemId} screen — others preserved`,
  });

  // Pre-populate priorResults so the fanout reuses the existing screen
  // HTML for every other item (no LLM call) and only regenerates the
  // target item.
  const priorResults: Record<string, unknown> = {};
  for (const key of Object.keys(allHtml)) {
    if (key.endsWith(".html") && key !== "index.html" && key !== targetFile) {
      const screenId = key.replace(/\.html$/, "");
      priorResults[screenId] = allHtml[key];
    }
  }

  const result = await engine.runStep({
    stepId: PRD_STEP_IDS.wireframeHtml,
    sessionId: session.id,
    inputs: session.slots,
    feedback: description,
    target: firstImpactItemId,
    onlyItemId: firstImpactItemId,
    priorResults,
    signal,
  });
  if (result.kind !== "completed") {
    // onlyItemId is set, so the fanout takes the single-item regen path
    // and never enters itemReview pause mode.
    throw new Error(
      "wireframeHtml single-item cascade returned unexpected paused"
    );
  }
  const out = result.outputs;
  const filesPayload = requireFileset(out, PRD_SLOT_IDS.wireframeFiles);
  const beforeFiles = existingFiles;
  const updated = await storage.setSlot(
    session.id,
    PRD_SLOT_IDS.wireframeFiles,
    filesPayload
  );
  const newFiles = requireFileset(updated.slots, PRD_SLOT_IDS.wireframeFiles);
  sse.send({
    type: "slot",
    slotId: PRD_SLOT_IDS.wireframeFiles,
    payload: newFiles,
  });
  fireDiffSummary({
    sessionId: session.id,
    slotId: PRD_SLOT_IDS.wireframeFiles,
    slotLabel: SLOT_LABEL[PRD_SLOT_IDS.wireframeFiles] ?? "Wireframe",
    before: beforeFiles,
    after: newFiles,
  });
  sse.send({
    type: "progress",
    op: "phase2.cascade",
    status: "completed",
    note: `Updated ${targetFile}`,
  });
}
