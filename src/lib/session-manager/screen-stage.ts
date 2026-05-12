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
import { requireMarkdown } from "@/lib/pipeline/slots";
import type { SessionLifecycle } from "@/lib/pipeline/state";
import { type SSEWriter } from "@/lib/streaming";
import { getStorage, type Session } from "@/lib/storage";
import { runWireframeStage } from "./wireframe-stage";

const SLOT_LABEL: Record<string, string> = Object.fromEntries(
  PRD_PIPELINE.slots.map((s) => [String(s.id), s.label] as const)
);

/**
 * Phase 2 Stage 1b — Screen Inventory.
 *
 * Thin wrapper around `engine.runStep("screen")`. The engine drives the
 * compose runner (extract substep + nav_validate substep + conditional
 * screen_correct substep + finalizeScreenList in reduce). This wrapper
 * translates StepProgressEvent into the legacy SSE op vocabulary.
 *
 * On success transitions to review:screen. On failure rolls back to
 * errorRollbackState (review:workflow by default).
 */

interface RunScreenStageInput {
  session: Session;
  sse: SSEWriter;
  signal?: AbortSignal;
  feedback?: string;
  errorRollbackState?: SessionLifecycle;
}

const engine = new PipelineEngine(PRD_PIPELINE);

export async function runScreenStage(
  input: RunScreenStageInput
): Promise<void> {
  const {
    session,
    sse,
    signal,
    feedback,
    errorRollbackState = {
      kind: "review",
      stepId: PRD_STEP_IDS.workflow,
    },
  } = input;
  const storage = getStorage();
  const sessionId = session.id;

  log.info("stage:screen", sessionId, "entering", {
    feedback: !!feedback,
    errorRollbackTo: errorRollbackState.kind,
  });

  const runningState: SessionLifecycle = {
    kind: "running",
    stepId: PRD_STEP_IDS.screen,
  };
  await storage.setState(sessionId, runningState);
  sse.send({ type: "state", state: runningState });
  sse.send({
    type: "progress",
    op: "phase2.screen_stage",
    status: "started",
    note: "Designing screens",
  });

  try {
    const compressedSession = await ensureChangeLogCompressed(sessionId);
    const changeHistory = changeLogWindowFor(compressedSession);

    sse.send({
      type: "progress",
      op: "phase2.screen_extract",
      status: "started",
      note: "Deriving screens",
    });

    const result = await engine.runStep({
      stepId: PRD_STEP_IDS.screen,
      sessionId,
      inputs: compressedSession.slots,
      priorOutputs: compressedSession.regenContext,
      changeHistory,
      feedback,
      signal,
      // M14.8: route extract-substep streaming tokens to slot_delta
      // events so the screen inventory builds progressively in the
      // top panel as the LLM produces it. The compose reduce later
      // replaces the streamed raw output with the canonical
      // formatted screen inventory.
      onSubstepDelta: (slotId, text) => {
        sse.send({ type: "slot_delta", slotId, text });
      },
      onProgress: (event) => {
        if (event.kind !== "substep") return;
        if (event.substepId === "extract" && event.status === "completed") {
          sse.send({
            type: "progress",
            op: "phase2.screen_extract",
            status: "completed",
            note: "Screens extracted",
          });
          sse.send({
            type: "progress",
            op: "phase2.nav_validate",
            status: "started",
            note: "Validating navigation graph",
          });
        }
        if (event.substepId === "validate" && event.status === "completed") {
          sse.send({
            type: "progress",
            op: "phase2.nav_validate",
            status: "completed",
            note: "Navigation graph validated",
          });
        }
        if (event.substepId === "correct") {
          if (event.status === "skipped") return;
          if (event.status === "started") {
            sse.send({
              type: "progress",
              op: "phase2.screen_correct",
              status: "started",
              note: "Patching screens to close gaps",
            });
          }
          if (event.status === "completed") {
            sse.send({
              type: "progress",
              op: "phase2.screen_correct",
              status: "completed",
              note: "Screens updated",
            });
          }
        }
      },
    });

    if (result.kind !== "completed") {
      // Screen step has no itemReview substep; this branch is defensive.
      throw new Error(
        `screen step returned unexpected ${result.kind}; itemReview is not enabled here`
      );
    }
    const out = result.outputs;
    const slotId = PRD_SLOT_IDS.screenInventory;
    const payload = requireMarkdown(out, slotId);
    const before = compressedSession.regenContext?.[slotId];
    const updated = await storage.setSlot(sessionId, slotId, payload);
    const newPayload = requireMarkdown(updated.slots, slotId);
    sse.send({
      type: "slot",
      slotId,
      payload: newPayload,
    });
    fireDiffSummary({
      sessionId,
      slotId,
      slotLabel: SLOT_LABEL[slotId] ?? slotId,
      before,
      after: newPayload,
    });
    sse.send({
      type: "progress",
      op: "phase2.screen_inventory",
      status: "completed",
      note: "Screen Inventory generated",
    });

    // M14.9: screen step's normal gate is now "auto" — instead of
    // pausing at review:screen, chain straight into the wireframe
    // stage so the per-screen visual fanout begins immediately. The
    // user reviews screens individually (text in top panel from
    // streamingSlotId; iframe in bottom panel from wireframeHtml.
    // screens fanout). On iteration-after-complete, `iterationGate`
    // is "review" — the cascade engine handles that path separately.
    const screenStepConfig = PRD_PIPELINE.steps.find(
      (s) => s.id === PRD_STEP_IDS.screen
    );
    const effectiveGate = screenStepConfig?.gate ?? "review";

    if (effectiveGate === "auto") {
      log.info(
        "stage:screen",
        sessionId,
        "gate=auto — chaining into wireframe stage"
      );
      sse.send({
        type: "progress",
        op: "phase2.screen_stage",
        status: "completed",
        note: "Screens ready - generating per-screen visuals",
      });
      // Refresh and chain into the wireframe stage (data + html
      // substeps). The wireframe stage's screens fanout pauses
      // per-screen, surfacing each visual under the Screens top-tab.
      const refreshed = (await storage.getSession(sessionId))!;
      await runWireframeStage({ session: refreshed, sse, signal });
      return;
    }

    const reviewState: SessionLifecycle = {
      kind: "review",
      stepId: PRD_STEP_IDS.screen,
    };
    await storage.setState(sessionId, reviewState);
    sse.send({ type: "state", state: reviewState });
    sse.send({
      type: "progress",
      op: "phase2.screen_stage",
      status: "completed",
      note: "Screens ready - review then approve to generate the wireframe",
    });
  } catch (err: unknown) {
    log.error(
      "stage:screen",
      sessionId,
      "stage failed",
      { errorRollbackState: errorRollbackState.kind },
      err
    );
    await storage.setState(sessionId, errorRollbackState);
    sse.send({ type: "state", state: errorRollbackState });
    sse.send({
      type: "progress",
      op: "phase2.screen_stage",
      status: "failed",
      note: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}
