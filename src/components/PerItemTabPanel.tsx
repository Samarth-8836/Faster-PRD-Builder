"use client";

import { useMemo } from "react";
import { ItemStatusBadge } from "./ItemStatusBadge";
import { Markdown } from "./Markdown";
import { Mermaid } from "./Mermaid";
import { approve } from "@/hooks/useSSE";
import { tryGetPipeline } from "@/lib/pipeline/configs";
import type { PerItemSlotConfig } from "@/lib/pipeline/types";
import { badgeStateFor, useDocumentStore } from "@/stores/document";
import { useChatStore } from "@/stores/chat";
import { useSessionStore } from "@/stores/session";

interface Props {
  /** The active top-tab slot id. The panel resolves this against
   *  `pipeline.ui.perItemSlots[activeTab]` to find the source step and
   *  renderer. If the active tab has no perItemSlots config, the
   *  panel renders nothing (DocumentPanel checks this before mounting). */
  activeTab: string;
}

/** Bottom-50% per-item panel — tab strip across the top, per-item
 *  payload body below, "Mark reviewed → next" button on the right when
 *  the user is on the currently-paused item.
 *
 *  Data source: `useDocumentStore.itemReviewState[sourceStepId]`.
 *  Driven by SSE events `slot_item_ready` (appends an item) /
 *  `slot_item_progress` (ephemeral badge) / `slot_item_marked` (review
 *  flag changes). */
export function PerItemTabPanel({ activeTab }: Props) {
  const current = useSessionStore((s) => s.current);
  const streaming = useChatStore((s) => s.streaming);
  const itemReviewStateMap = useDocumentStore((s) => s.itemReviewState);
  const selectedItemMap = useDocumentStore((s) => s.selectedItem);
  const setSelected = useDocumentStore((s) => s.setSelectedItem);

  const pipeline = tryGetPipeline(current?.pipelineId);
  const cfg: PerItemSlotConfig | undefined =
    pipeline?.ui?.perItemSlots?.[activeTab];
  if (!cfg || !pipeline) return null;

  const sourceStepIdStr = String(cfg.sourceStepId);
  const review = itemReviewStateMap[sourceStepIdStr];
  if (!review || review.generationOrder.length === 0) return null;

  const fallbackSelected =
    review.generationOrder[review.generationOrder.length - 1]!;
  const selected = selectedItemMap[sourceStepIdStr] ?? fallbackSelected;
  const payload = review.partialResults[selected];

  const state = current?.state;
  const isPausedHere =
    state?.kind === "review:item" &&
    String(state.stepId) === sourceStepIdStr &&
    state.itemId === selected;
  const alreadyReviewed = Boolean(review.reviewed[selected]);
  const needsReReview = Boolean(review.needsReReview[selected]);
  // M14.10: the eligibility-to-approve checks (paused-here OR
  // needs-rereview AND not-already-reviewed) are independent of
  // streaming. `streaming` only suppresses the click — we surface that
  // distinction in the button text below ("Working…") so the user
  // knows why the button is briefly inert after they just clicked it.
  const eligibleToApprove =
    (isPausedHere || needsReReview) && !alreadyReviewed;
  const canMarkReviewed = eligibleToApprove && !streaming;

  const reviewedCount = useMemo(() => {
    return review.generationOrder.reduce(
      (n, id) => (review.reviewed[id] ? n + 1 : n),
      0
    );
  }, [review.generationOrder, review.reviewed]);

  async function handleMarkReviewed() {
    if (!current) return;
    await approve(current.id, { itemId: selected });
  }

  return (
    <div className="flex h-full flex-col border-t border-neutral-800 bg-neutral-950/40">
      <div className="flex items-center justify-between border-b border-neutral-800 px-3 py-1.5">
        <div className="flex flex-1 items-center gap-1 overflow-x-auto">
          {review.generationOrder.map((itemId) => {
            const badge = badgeStateFor(review, itemId);
            const title =
              cfg.itemTitleFromPayload?.(
                review.partialResults[itemId],
                itemId
              ) ?? itemId;
            const isActive = itemId === selected;
            return (
              <button
                key={itemId}
                onClick={() => setSelected(sourceStepIdStr, itemId)}
                className={`flex shrink-0 items-center gap-1.5 border-b-2 -mb-px px-2 py-1 text-xs transition ${
                  isActive
                    ? "border-blue-500 text-neutral-100"
                    : "border-transparent text-neutral-500 hover:text-neutral-300"
                }`}
                title={title}
              >
                <ItemStatusBadge state={badge} />
                <span className="max-w-[14ch] truncate">{title}</span>
              </button>
            );
          })}
        </div>
        <div className="ml-2 shrink-0 text-[10px] uppercase tracking-wider text-neutral-500">
          {reviewedCount}/{review.generationOrder.length} reviewed
        </div>
      </div>

      <div
        className={
          cfg.renderer === "iframe"
            ? "relative flex-1 overflow-hidden"
            : "relative flex-1 overflow-y-auto px-5 py-4"
        }
      >
        {renderBody({
          renderer: cfg.renderer,
          payload,
          sessionId: current?.id ?? "",
          itemId: selected,
          itemVersion: review.itemVersion[selected] ?? 0,
        })}
      </div>

      <div className="flex items-center justify-between border-t border-neutral-800 px-3 py-2">
        <div className="text-[11px] text-neutral-500">
          {isPausedHere && !alreadyReviewed && "Reviewing this item now"}
          {!isPausedHere && needsReReview && (
            <span className="text-orange-300">
              Updated since last review — click to re-confirm
            </span>
          )}
          {!isPausedHere && !needsReReview && alreadyReviewed && (
            <span className="text-emerald-400">Reviewed</span>
          )}
          {!isPausedHere && !needsReReview && !alreadyReviewed && (
            <span className="text-neutral-600">Not yet active</span>
          )}
        </div>
        <button
          onClick={() => void handleMarkReviewed()}
          disabled={!canMarkReviewed}
          className="rounded-md bg-emerald-600 px-3 py-1 text-xs font-medium text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:bg-neutral-800 disabled:text-neutral-500"
          title={
            streaming && eligibleToApprove
              ? "Server is preparing the next item — try again in a moment"
              : isPausedHere
                ? "Approve this item and advance to the next"
                : needsReReview
                  ? "Mark this item reviewed again"
                  : "Available only on the currently-paused item"
          }
        >
          {alreadyReviewed
            ? "Reviewed"
            : streaming && eligibleToApprove
              ? "Working…"
              : isPausedHere
                ? "Mark reviewed → next"
                : "Mark reviewed"}
        </button>
      </div>
    </div>
  );
}

interface RenderBodyArgs {
  renderer: PerItemSlotConfig["renderer"];
  payload: unknown;
  /** Required for iframe renderer; ignored elsewhere. */
  sessionId: string;
  /** Required for iframe renderer; for PRD's wireframeHtml.screens
   *  fanout, itemId IS the screen id. */
  itemId: string;
  /** Cache-buster query param so the iframe reloads on regen. */
  itemVersion: number;
}

function renderBody({
  renderer,
  payload,
  sessionId,
  itemId,
  itemVersion,
}: RenderBodyArgs): React.ReactElement {
  if (payload === undefined || payload === null) {
    return (
      <div className="px-5 py-4 text-sm text-neutral-600">
        Item not yet generated.
      </div>
    );
  }
  if (renderer === "mermaid") {
    // M14.3: workflow_detail parser populates payload.mermaid with the
    // diagram text only (no ``` fences). Render it directly via the
    // lazy-loaded Mermaid component so the diagram fills the panel.
    if (
      typeof payload === "object" &&
      payload !== null &&
      "mermaid" in payload &&
      typeof (payload as { mermaid?: unknown }).mermaid === "string" &&
      (payload as { mermaid: string }).mermaid.trim().length > 0
    ) {
      return <Mermaid chart={(payload as { mermaid: string }).mermaid} />;
    }
    // Fallback: feed the payload through Markdown so an embedded
    // ```mermaid code block (if the parser didn't extract it) still
    // renders via the Markdown component's mermaid handler.
    const text = typeof payload === "string" ? payload : safeStringify(payload);
    return <Markdown>{text}</Markdown>;
  }
  if (renderer === "markdown") {
    const text = typeof payload === "string" ? payload : safeStringify(payload);
    return <Markdown>{text}</Markdown>;
  }
  if (renderer === "iframe") {
    // M14.4: per-screen HTML mockup served by /api/wireframe. The
    // route reads from session.itemReviewState during the walk
    // (before wireframeFiles is reduced) and falls back to the final
    // fileset post-reduce. data.js is served from
    // session.slots[wireframeData] on the fly, so window.DATA is
    // populated and the inline render scripts work.
    if (!sessionId || !itemId) {
      return (
        <div className="p-4 text-sm text-neutral-600">
          Waiting for session metadata.
        </div>
      );
    }
    const src = `/api/wireframe/${encodeURIComponent(sessionId)}/${encodeURIComponent(itemId)}.html?v=${itemVersion}`;
    return (
      <iframe
        // Keying on itemId+version forces a fresh DOM iframe (and a
        // fresh fetch) whenever the screen is regenerated.
        key={`${itemId}:${itemVersion}`}
        src={src}
        sandbox="allow-scripts"
        title={`Screen mockup: ${itemId}`}
        className="h-full w-full border-0 bg-white"
      />
    );
  }
  return (
    <div className="px-5 py-4 text-sm text-neutral-600">Unknown renderer.</div>
  );
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
