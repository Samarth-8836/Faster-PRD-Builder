"use client";

import { useMemo, useState } from "react";
import { HistoryPanel } from "./HistoryPanel";
import { Markdown } from "./Markdown";
import { PerItemTabPanel } from "./PerItemTabPanel";
import { PhaseIndicator } from "./PhaseIndicator";
import { WireframeViewer } from "./WireframeViewer";
import { approve, validatePhase1 } from "@/hooks/useSSE";
import { tryGetPipeline } from "@/lib/pipeline/configs";
import type { DocSlot, StepConfig } from "@/lib/pipeline/types";
import { useChatStore } from "@/stores/chat";
import { useDocumentStore } from "@/stores/document";
import { useSessionStore } from "@/stores/session";

export function DocumentPanel() {
  const slots = useDocumentStore((s) => s.slots);
  const activeTab = useDocumentStore((s) => s.activeTab);
  const setActiveTab = useDocumentStore((s) => s.setActiveTab);
  const itemReviewStateMap = useDocumentStore((s) => s.itemReviewState);
  const current = useSessionStore((s) => s.current);
  const streaming = useChatStore((s) => s.streaming);
  const [historyOpen, setHistoryOpen] = useState(false);

  const pipeline = tryGetPipeline(current?.pipelineId);
  const visibleSlots: readonly DocSlot[] = useMemo(
    () => (pipeline ? pipeline.slots.filter((s) => s.kind !== "json") : []),
    [pipeline]
  );
  const stepIndex: ReadonlyMap<string, StepConfig> = useMemo(
    () =>
      new Map(
        (pipeline?.steps ?? []).map((s) => [String(s.id), s] as const)
      ),
    [pipeline]
  );

  const state = current?.state;
  const interactiveSlotId = pipeline
    ? String(pipeline.ui?.interactiveSlot ?? pipeline.driftAnchor)
    : null;
  const interactiveClient = interactiveSlotId
    ? slots[interactiveSlotId]
    : undefined;
  const hasInteractive = Boolean(
    interactiveClient?.payload.kind === "markdown" &&
      interactiveClient.payload.content.length > 0
  );

  const showDoneButton =
    hasInteractive && state?.kind === "phase1" && interactiveClient?.finalized;

  const reviewStep =
    state?.kind === "review" ? stepIndex.get(String(state.stepId)) : undefined;
  const reviewStepProduceSlot = reviewStep?.produces[0];
  const reviewSlotPopulated = reviewStepProduceSlot
    ? Boolean(slots[String(reviewStepProduceSlot)]?.finalized)
    : false;
  // M14: if the review step has lingering itemReviewState (e.g. M14.6's
  // impact analyzer regenerated some items and marked them
  // needsReReview), gate the step-level approve until the user has
  // walked the per-item tabs. In M14.2 the server clears
  // itemReviewState on fanout reduce, so this evaluates to true by the
  // time state === "review:stepId" — gating is implicit.
  const reviewStepItemState = reviewStep
    ? itemReviewStateMap[String(reviewStep.id)]
    : undefined;
  const allItemsReviewed =
    !reviewStepItemState ||
    reviewStepItemState.generationOrder.every(
      (id) =>
        reviewStepItemState.reviewed[id] &&
        !reviewStepItemState.needsReReview[id]
    );
  const showApprove =
    state?.kind === "review" && reviewSlotPopulated && Boolean(reviewStep);
  const approveLabel = reviewStep?.approveLabel ?? "Approve";
  const approveDisabledReason =
    !allItemsReviewed && reviewStepItemState
      ? `${reviewStepItemState.generationOrder.filter((id) => !reviewStepItemState.reviewed[id] || reviewStepItemState.needsReReview[id]).length} item(s) still need review`
      : undefined;

  // The terminal-step slot id (for the "Export" gate). For PRD that's the
  // wireframe fileset; for research-report it's the final report markdown.
  const terminalSlotId = pipeline
    ? String(
        pipeline.steps[pipeline.steps.length - 1]?.produces[0] ?? ""
      )
    : "";
  const terminalReady = terminalSlotId
    ? Boolean(slots[terminalSlotId]?.finalized)
    : false;
  const showExport =
    current && (terminalReady || state?.kind === "complete");

  async function handleDone() {
    if (!current) return;
    try {
      await validatePhase1(current.id);
    } catch (err) {
      useChatStore.getState().appendSystem(
        `Error: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  async function handleApprove() {
    if (!current) return;
    try {
      await approve(current.id);
    } catch (err) {
      useChatStore.getState().appendSystem(
        `Error: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  return (
    <div className="flex h-full flex-col">
      <header className="border-b border-neutral-800 px-4 py-3">
        {state && pipeline && (
          <div className="mb-2">
            <PhaseIndicator state={state} pipeline={pipeline} />
          </div>
        )}
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-xs uppercase tracking-wider text-neutral-500">
              <span>Document</span>
              {current && current.pipelineVersion > 1 && (
                <span
                  className="rounded border border-neutral-700 bg-neutral-900 px-1.5 py-0.5 text-[10px] font-medium text-neutral-300"
                  title={`Locked pipeline version ${current.pipelineVersion}`}
                >
                  v{current.pipelineVersion}
                </span>
              )}
            </div>
            <div className="truncate text-sm font-semibold text-neutral-200">
              {current
                ? current.title
                : (pipeline?.slots[0]?.label ?? "Document")}
            </div>
          </div>
          <div className="flex items-center gap-2">
            {current && (
              <button
                onClick={() => setHistoryOpen(true)}
                className="rounded-md border border-neutral-700 bg-neutral-900 px-3 py-1 text-xs font-medium text-neutral-200 hover:bg-neutral-800"
                title="View confirmed change history"
              >
                History
              </button>
            )}
            {showExport && current && (
              <a
                href={`/api/export/${current.id}`}
                className="rounded-md border border-neutral-700 bg-neutral-900 px-3 py-1 text-xs font-medium text-neutral-200 hover:bg-neutral-800"
              >
                Export ↓
              </a>
            )}
            {showDoneButton && (
              <button
                onClick={() => void handleDone()}
                disabled={streaming}
                className="rounded-md bg-emerald-600 px-3 py-1 text-xs font-medium text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:bg-neutral-800 disabled:text-neutral-500"
              >
                Done - Validate &amp; Complete Phase 1
              </button>
            )}
            {showApprove && (
              <button
                onClick={() => void handleApprove()}
                disabled={streaming || !allItemsReviewed}
                title={approveDisabledReason}
                className="rounded-md bg-emerald-600 px-3 py-1 text-xs font-medium text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:bg-neutral-800 disabled:text-neutral-500"
              >
                {approveLabel}
              </button>
            )}
          </div>
        </div>
        <DocumentTabs
          activeTab={activeTab}
          onSelect={setActiveTab}
          visibleSlots={visibleSlots}
        />
      </header>
      <DocumentBody activeTab={activeTab} visibleSlots={visibleSlots} />
      <HistoryPanel open={historyOpen} onClose={() => setHistoryOpen(false)} />
    </div>
  );
}

function DocumentBody({
  activeTab,
  visibleSlots,
}: {
  activeTab: string | null;
  visibleSlots: readonly DocSlot[];
}) {
  const slots = useDocumentStore((s) => s.slots);
  const itemReviewStateMap = useDocumentStore((s) => s.itemReviewState);
  const current = useSessionStore((s) => s.current);
  const pipeline = tryGetPipeline(current?.pipelineId);

  const slot = activeTab
    ? visibleSlots.find((s) => String(s.id) === activeTab)
    : undefined;
  if (!slot) {
    return (
      <div className="flex-1 overflow-y-auto px-6 py-5">
        <div className="text-sm text-neutral-600">
          {visibleSlots[0]?.emptyMessage ?? "Nothing to display yet."}
        </div>
      </div>
    );
  }

  const client = slots[String(slot.id)];

  // M14: when the active top-tab has a perItemSlots config AND the
  // source step has populated itemReviewState, split vertically. Top
  // 50% is the master writeup (existing slot view); bottom 50% is
  // the PerItemTabPanel.
  const perItemCfg =
    activeTab && pipeline?.ui?.perItemSlots?.[activeTab]
      ? pipeline.ui.perItemSlots[activeTab]
      : undefined;
  const sourceStepIdStr = perItemCfg
    ? String(perItemCfg.sourceStepId)
    : undefined;
  const hasItemReview =
    sourceStepIdStr &&
    Boolean(itemReviewStateMap[sourceStepIdStr]?.generationOrder.length);

  let topBody: React.ReactElement;
  if (slot.kind === "fileset") {
    // Filesets never get split (the WireframeViewer iframe owns the
    // whole area). PerItemSlots configs only point at markdown
    // top-tabs in practice.
    return (
      <div className="flex-1 overflow-hidden p-4">
        {client?.finalized ? (
          <WireframeViewer />
        ) : (
          <div className="flex h-full items-center justify-center text-sm text-neutral-600">
            {slot.emptyMessage ?? "Not generated yet."}
          </div>
        )}
      </div>
    );
  } else {
    const content =
      client?.payload.kind === "markdown" ? client.payload.content : "";
    topBody =
      content.length > 0 ? (
        <Markdown>{content}</Markdown>
      ) : (
        <div className="text-sm text-neutral-600">
          {slot.emptyMessage ?? "Not generated yet."}
        </div>
      );
  }

  if (hasItemReview && activeTab) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
          {topBody}
        </div>
        <div className="min-h-0 flex-1">
          <PerItemTabPanel activeTab={activeTab} />
        </div>
      </div>
    );
  }

  return <div className="flex-1 overflow-y-auto px-6 py-5">{topBody}</div>;
}

function DocumentTabs({
  activeTab,
  onSelect,
  visibleSlots,
}: {
  activeTab: string | null;
  onSelect: (id: string | null) => void;
  visibleSlots: readonly DocSlot[];
}) {
  const slots = useDocumentStore((s) => s.slots);
  const itemReviewStateMap = useDocumentStore((s) => s.itemReviewState);
  const current = useSessionStore((s) => s.current);
  const pipeline = tryGetPipeline(current?.pipelineId);
  const visible = visibleSlots.filter((slot) => {
    const slotId = String(slot.id);
    const client = slots[slotId];
    // M14: a perItemSlots top-tab is visible as soon as the source
    // step has any items in itemReviewState — even if the slot's own
    // payload hasn't been reduced yet. Without this, workflowMap
    // wouldn't appear in the tab strip during workflow_detail's
    // itemReview walk (the slot is empty until reduce).
    const perItemCfg = pipeline?.ui?.perItemSlots?.[slotId];
    if (perItemCfg) {
      const sourceStepIdStr = String(perItemCfg.sourceStepId);
      const review = itemReviewStateMap[sourceStepIdStr];
      if (review && review.generationOrder.length > 0) return true;
    }
    if (!client) return false;
    if (slot.kind === "fileset") return client.finalized;
    if (slot.kind === "markdown") {
      return (
        client.payload.kind === "markdown" &&
        client.payload.content.length > 0
      );
    }
    return false;
  });
  if (visible.length <= 1) return null;

  return (
    <div className="mt-3 flex gap-1 border-b border-neutral-800 -mb-3">
      {visible.map((slot) => {
        const id = String(slot.id);
        const isActive = activeTab === id;
        const version = slots[id]?.payload.version ?? 0;
        return (
          <button
            key={id}
            onClick={() => onSelect(id)}
            className={`px-3 py-1.5 text-xs font-medium border-b-2 -mb-px transition ${
              isActive
                ? "border-blue-500 text-neutral-100"
                : "border-transparent text-neutral-500 hover:text-neutral-300"
            }`}
          >
            {slot.label}
            {version > 0 && (
              <span className="ml-2 text-[10px] uppercase tracking-wider text-neutral-600">
                v{version}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
