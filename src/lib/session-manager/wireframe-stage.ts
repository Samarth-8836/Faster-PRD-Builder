import {
  changeLogWindowFor,
  ensureChangeLogCompressed,
} from "@/lib/context";
import { log } from "@/lib/logging";
import { fireDiffSummary } from "@/lib/operations";
import { PipelineEngine } from "@/lib/pipeline";
import {
  PRD_PIPELINE,
  PRD_SLOT_IDS,
  PRD_STEP_IDS,
} from "@/lib/pipeline/configs/prd-builder";
import { requireFileset, requireJson } from "@/lib/pipeline/slots";
import type { SessionLifecycle } from "@/lib/pipeline/state";
import type { SlotPayload } from "@/lib/pipeline/types";
import { type SSEWriter } from "@/lib/streaming";
import { getStorage, type Session } from "@/lib/storage";
import {
  kickLookaheadAfterPause,
  persistAndEmitPause,
} from "./item-review";

const SLOT_LABEL: Record<string, string> = Object.fromEntries(
  PRD_PIPELINE.slots.map((s) => [String(s.id), s.label] as const)
);

/**
 * Phase 2 Stage 2 — Wireframe.
 *
 * Walks two engine steps:
 *   `wireframeData`  — produces the JSON sample data slot
 *   `wireframeHtml`  — composes index.html + per-screen HTML files into the
 *                      wireframeFiles fileset slot
 *
 * Persists both slots and emits the legacy progress vocabulary so the UI
 * doesn't need to change. On success transitions to review:wireframeHtml.
 * On failure rolls back to review:screen.
 */

interface RunWireframeStageInput {
  session: Session;
  sse: SSEWriter;
  signal?: AbortSignal;
}

const engine = new PipelineEngine(PRD_PIPELINE);

export async function runWireframeStage(
  input: RunWireframeStageInput
): Promise<void> {
  const { session, sse, signal } = input;
  const storage = getStorage();
  const sessionId = session.id;

  log.info("stage:wireframe", sessionId, "entering");

  try {
    const compressedSession = await ensureChangeLogCompressed(sessionId);
    const changeHistory = changeLogWindowFor(compressedSession);

    // M14.10b: skip wireframeData regen when the slot is already
    // populated. Each item-approve in the wireframeHtml.screens fanout
    // re-dispatches the whole wireframe stage via dispatchPrdStage;
    // without this skip we'd burn a 15–30s LLM call regenerating
    // sample data on every approve, AND the data would change each
    // time (LLM is non-deterministic) so already-reviewed screens
    // would reference different sample data than the new ones.
    //
    // wireframeData regenerates only when the cascade dispatcher
    // explicitly clears it (Screen Inventory iteration or Sample Data
    // iteration), which is the correct behavior.
    const existingData = compressedSession.slots[PRD_SLOT_IDS.wireframeData];
    let dataOut: Record<string, SlotPayload>;

    if (existingData && existingData.kind === "json") {
      const entityCount = Object.keys(
        existingData.data as Record<string, unknown>
      ).length;
      log.info(
        "stage:wireframe",
        sessionId,
        "wireframeData populated — skipping regen",
        { entityCount }
      );
      dataOut = { [PRD_SLOT_IDS.wireframeData]: existingData };
      // No state transition or progress events — we go straight into
      // the wireframeHtml step. The session is briefly still in
      // review:item from the prior pause; the next setState below
      // moves it to running:wireframeHtml.
    } else {
      // First pass or cascade-driven regen. Run the wireframeData step.
      const runningDataState: SessionLifecycle = {
        kind: "running",
        stepId: PRD_STEP_IDS.wireframeData,
      };
      await storage.setState(sessionId, runningDataState);
      sse.send({ type: "state", state: runningDataState });
      sse.send({
        type: "progress",
        op: "phase2.wireframe",
        status: "started",
        note: "Generating wireframe HTML and sample data",
      });
      sse.send({
        type: "progress",
        op: "phase2.dummy_data",
        status: "started",
        note: "Generating realistic sample data",
      });
      const dataResult = await engine.runStep({
        stepId: PRD_STEP_IDS.wireframeData,
        sessionId,
        inputs: compressedSession.slots,
        priorOutputs: compressedSession.regenContext,
        changeHistory,
        signal,
      });
      if (dataResult.kind !== "completed") {
        throw new Error(
          "wireframeData step is a single runner; it cannot pause for itemReview"
        );
      }
      dataOut = dataResult.outputs;
      const dataPayload = requireJson(dataOut, PRD_SLOT_IDS.wireframeData);
      const dataKeyCount = Object.keys(
        dataPayload.data as Record<string, unknown>
      ).length;

      // Persist the data slot.
      const beforeData =
        compressedSession.regenContext?.[PRD_SLOT_IDS.wireframeData];
      const afterData = await storage.setSlot(
        sessionId,
        PRD_SLOT_IDS.wireframeData,
        dataPayload
      );
      sse.send({
        type: "slot",
        slotId: PRD_SLOT_IDS.wireframeData,
        payload: afterData.slots[PRD_SLOT_IDS.wireframeData] as SlotPayload,
      });
      fireDiffSummary({
        sessionId,
        slotId: PRD_SLOT_IDS.wireframeData,
        slotLabel: SLOT_LABEL[PRD_SLOT_IDS.wireframeData] ?? "Sample Data",
        before: beforeData,
        after: afterData.slots[PRD_SLOT_IDS.wireframeData]!,
      });
      sse.send({
        type: "progress",
        op: "phase2.dummy_data",
        status: "completed",
        note: `Sample data ready (${dataKeyCount} entities)`,
      });
    }

    // Transition to running:wireframeHtml.
    const runningHtmlState: SessionLifecycle = {
      kind: "running",
      stepId: PRD_STEP_IDS.wireframeHtml,
    };
    await storage.setState(sessionId, runningHtmlState);
    sse.send({ type: "state", state: runningHtmlState });

    // Step 2: wireframeHtml
    let screensTotal = 0;
    let screensCompleted = 0;
    const htmlItemReview =
      compressedSession.itemReviewState?.[String(PRD_STEP_IDS.wireframeHtml)];
    // M14.10b: only emit "Building index.html" when shell substep
    // actually runs. On resume the compose runner skips shell because
    // it's already in priorSubResults; emitting "started" then never
    // emitting "completed" leaves a stuck ticker in the UI.
    const shellAlreadyDone = !!htmlItemReview?.priorSubResults?.shell;
    if (!shellAlreadyDone) {
      sse.send({
        type: "progress",
        op: "phase2.wireframe_shell",
        status: "started",
        note: "Building index.html",
      });
    }

    log.info("stage:wireframe", sessionId, "calling engine.runStep(wireframeHtml)", {
      hasItemReview: !!htmlItemReview,
      reviewedCount: htmlItemReview
        ? Object.keys(htmlItemReview.reviewed).length
        : 0,
      partialCount: htmlItemReview
        ? Object.keys(htmlItemReview.partialResults).length
        : 0,
    });

    const htmlResult = await engine.runStep({
      stepId: PRD_STEP_IDS.wireframeHtml,
      sessionId,
      inputs: { ...compressedSession.slots, ...dataOut },
      priorOutputs: compressedSession.regenContext,
      changeHistory,
      priorResults: htmlItemReview?.partialResults,
      subResults: htmlItemReview?.priorSubResults,
      // M14.7: thread reviewed flags so the screens fanout pauses on
      // every not-yet-reviewed screen even if it was harvested from
      // lookahead.
      reviewedItems: htmlItemReview?.reviewed,
      signal,
      onProgress: (event) => {
        if (event.kind === "substep") {
          if (event.substepId === "shell" && event.status === "completed") {
            sse.send({
              type: "progress",
              op: "phase2.wireframe_shell",
              status: "completed",
              note: "Shell ready",
            });
            sse.send({
              type: "progress",
              op: "phase2.screen_html",
              status: "started",
              note: "Rendering per-screen HTML",
            });
          }
          if (event.substepId === "screens" && event.status === "completed") {
            sse.send({
              type: "progress",
              op: "phase2.screen_html",
              status: "completed",
              note: `All ${screensTotal} screens rendered`,
            });
          }
        }
        if (event.kind === "fanout_item") {
          if (event.status === "started") screensTotal += 1;
          if (event.status === "completed") {
            screensCompleted += 1;
            sse.send({
              type: "progress",
              op: "phase2.screen_html",
              status: "started",
              note: `${screensCompleted}/${screensTotal} screens rendered`,
            });
          }
          // M14: per-item progress for the bottom-tab UI.
          sse.send({
            type: "slot_item_progress",
            slotId: String(PRD_SLOT_IDS.wireframeFiles),
            stepId: String(PRD_STEP_IDS.wireframeHtml),
            subStepId: event.substepId,
            itemId: event.itemId,
            status: event.status,
            note: event.note,
          });
        }
      },
    });

    if (htmlResult.kind === "paused") {
      log.info("stage:wireframe", sessionId, "paused at screen", {
        substepId: htmlResult.subStepId,
        itemId: htmlResult.itemId,
        itemIndex: htmlResult.itemIndex,
        total: htmlResult.total,
      });
      await persistAndEmitPause({
        sessionId,
        slotId: String(PRD_SLOT_IDS.wireframeFiles),
        result: htmlResult,
        sse,
        existingReviewed: htmlItemReview?.reviewed,
        existingNeedsReReview: htmlItemReview?.needsReReview,
      });
      // M14.5: kick lookahead for the next screen(s). The inputs map
      // here includes the freshly-generated wireframeData from the
      // earlier dataResult — the lookahead's buildUserMessage will
      // read the data shape from there.
      kickLookaheadAfterPause({
        sessionId,
        pipelineId: PRD_PIPELINE.id,
        paused: htmlResult,
        inputs: { ...compressedSession.slots, ...dataOut },
        priorOutputs: compressedSession.regenContext,
        changeHistory,
      });
      return;
    }

    const htmlOut = htmlResult.outputs;

    sse.send({
      type: "progress",
      op: "phase2.wireframe_smoke",
      status: "completed",
      note: "All screens linked and reachable",
    });

    const filesPayload = requireFileset(htmlOut, PRD_SLOT_IDS.wireframeFiles);
    const beforeFiles =
      compressedSession.regenContext?.[PRD_SLOT_IDS.wireframeFiles];
    const updated = await storage.setSlot(
      sessionId,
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
      sessionId,
      slotId: PRD_SLOT_IDS.wireframeFiles,
      slotLabel: SLOT_LABEL[PRD_SLOT_IDS.wireframeFiles] ?? "Wireframe",
      before: beforeFiles,
      after: newFiles,
    });

    // M14: clear per-item state now that wireframeHtml has reduced.
    if (htmlItemReview) {
      await storage.setItemReviewState(
        sessionId,
        String(PRD_STEP_IDS.wireframeHtml),
        null
      );
    }

    const reviewState: SessionLifecycle = {
      kind: "review",
      stepId: PRD_STEP_IDS.wireframeHtml,
    };
    await storage.setState(sessionId, reviewState);
    sse.send({ type: "state", state: reviewState });
    sse.send({
      type: "progress",
      op: "phase2.wireframe",
      status: "completed",
      note: "Wireframe ready - click the Wireframe tab to view",
    });
  } catch (err: unknown) {
    log.error(
      "stage:wireframe",
      sessionId,
      "stage failed",
      {},
      err
    );
    const errState: SessionLifecycle = {
      kind: "review",
      stepId: PRD_STEP_IDS.screen,
    };
    await storage.setState(sessionId, errState);
    sse.send({ type: "state", state: errState });
    sse.send({
      type: "progress",
      op: "phase2.wireframe",
      status: "failed",
      note: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}
