"use client";

import { create } from "zustand";
import type { SlotPayload } from "@/lib/pipeline/types";
import type { ItemReviewState } from "@/lib/storage";

export interface ClientSlotState {
  payload: SlotPayload;
  /** True once the canonical (non-streamed) payload has been seen.
   *  Streaming-in-progress slots have `finalized: false`. */
  finalized: boolean;
}

/** Ephemeral per-item LLM-call status. Not persisted server-side.
 *  Drives the ⏳ "Generating" badge on a tab until the slot_item_ready
 *  event upgrades the badge to ● "Needs review". */
export type ItemProgressStatus = "queued" | "started" | "completed" | "failed";

/** Per-step bottom-tab UI state. Mirrors Session.itemReviewState plus a
 *  transient itemStatus map for in-flight LLM calls. */
export interface ItemReviewClient extends ItemReviewState {
  /** itemId -> ephemeral status. Cleared on session load; populated
   *  from `slot_item_progress` SSE events. */
  itemStatus: Record<string, ItemProgressStatus>;
  /** itemId -> monotonically-increasing version. Bumps each time
   *  `addItemReady` fires. Used as a cache-buster for iframe
   *  renderers — appending `?v=<n>` to the iframe src forces a
   *  reload when an item's content regenerates (e.g., M14.6
   *  impact-analyzer-driven regeneration of a previously-reviewed
   *  item). */
  itemVersion: Record<string, number>;
}

/** Effective per-item badge state derived from server flags + ephemeral
 *  progress + payload presence. Used by ItemStatusBadge consumers. */
export type ItemBadgeState =
  | "generating"
  | "queued"
  | "needs_review"
  | "reviewed"
  | "updated"
  | "failed";

interface DocumentStore {
  /** Slot id -> client-side state. Storage shape and SSE wire shape are
   *  both slot-keyed maps; this mirrors them. */
  slots: Record<string, ClientSlotState>;
  /** Currently visible tab. May be a slot id, or `null` if no slot is
   *  visible yet (initial state). */
  activeTab: string | null;
  /** M14: stepId -> per-step item-review state mirror. Populated by SSE
   *  events (slot_item_ready, slot_item_progress, slot_item_marked) and
   *  by loadSession hydration. */
  itemReviewState: Record<string /* stepId */, ItemReviewClient>;
  /** M14: which item id is currently selected in the bottom-tab strip
   *  for a given stepId. Defaults to the most-recently-readied item. */
  selectedItem: Record<string /* stepId */, string>;
  reset: () => void;
  /** Append streamed text to the markdown content of a slot. Creates the
   *  slot if missing (treated as starting a fresh stream). */
  appendDelta: (slotId: string, text: string) => void;
  /** Set the canonical payload for a slot. Auto-switches the active tab to
   *  this slot the first time it goes finalized. */
  setSlot: (slotId: string, payload: SlotPayload) => void;
  /** Drop a slot from the client view (cascade rewound past it). */
  clearSlot: (slotId: string) => void;
  setActiveTab: (slotId: string | null) => void;
  /** M14: replace (or clear with null) the entire per-step item-review
   *  state. Used by loadSession hydration; subsequent SSE events
   *  mutate via the more targeted actions below. */
  setItemReviewForStep: (stepId: string, state: ItemReviewClient | null) => void;
  /** M14: record that an item just finalized (slot_item_ready). Adds
   *  to generationOrder if new, stores the payload, clears the
   *  ephemeral progress status, and selects this item if no item is
   *  currently selected for the step. */
  addItemReady: (
    stepId: string,
    itemId: string,
    payload: unknown,
    pausedSubStepId?: string
  ) => void;
  /** M14: ephemeral progress for an in-flight LLM call. */
  setItemProgress: (
    stepId: string,
    itemId: string,
    status: ItemProgressStatus
  ) => void;
  /** M14: mark a previously-readied item reviewed (badge -> ✓). */
  markItemReviewed: (stepId: string, itemId: string) => void;
  /** M14.6 hook: mark a previously-reviewed item as needing re-review
   *  after the impact analyzer regenerated it. */
  markItemNeedsReReview: (stepId: string, itemId: string) => void;
  /** M14: change which item is shown in the bottom-tab body for a step. */
  setSelectedItem: (stepId: string, itemId: string) => void;
}

const emptyClient: ItemReviewClient = {
  reviewed: {},
  needsReReview: {},
  generationOrder: [],
  partialResults: {},
  itemStatus: {},
  itemVersion: {},
};

export const useDocumentStore = create<DocumentStore>((set) => ({
  slots: {},
  activeTab: null,
  itemReviewState: {},
  selectedItem: {},
  reset: () =>
    set({ slots: {}, activeTab: null, itemReviewState: {}, selectedItem: {} }),
  appendDelta: (slotId, text) =>
    set((state) => {
      const existing = state.slots[slotId];
      const baseContent =
        existing && existing.payload.kind === "markdown"
          ? existing.payload.content
          : "";
      const baseVersion = existing?.payload.version ?? 0;
      return {
        slots: {
          ...state.slots,
          [slotId]: {
            payload: {
              kind: "markdown",
              content: baseContent + text,
              version: baseVersion,
            },
            finalized: false,
          },
        },
      };
    }),
  setSlot: (slotId, payload) =>
    set((state) => {
      const wasFinalized = state.slots[slotId]?.finalized ?? false;
      const nextSlots = {
        ...state.slots,
        [slotId]: { payload, finalized: true },
      };
      // Auto-switch the visible tab the first time a slot goes finalized,
      // so the user sees fresh content as it produces.
      const nextActiveTab = !wasFinalized ? slotId : state.activeTab;
      return { slots: nextSlots, activeTab: nextActiveTab };
    }),
  clearSlot: (slotId) =>
    set((state) => {
      const nextSlots = { ...state.slots };
      delete nextSlots[slotId];
      // If the cleared slot was the active tab, fall back to whichever
      // populated slot remains (any kind), or null.
      const nextActiveTab =
        state.activeTab === slotId
          ? (Object.keys(nextSlots)[0] ?? null)
          : state.activeTab;
      return { slots: nextSlots, activeTab: nextActiveTab };
    }),
  setActiveTab: (activeTab) => set({ activeTab }),
  setItemReviewForStep: (stepId, state) =>
    set((s) => {
      const next = { ...s.itemReviewState };
      const nextSelected = { ...s.selectedItem };
      if (state === null) {
        delete next[stepId];
        delete nextSelected[stepId];
      } else {
        next[stepId] = state;
        // Pick a sensible default selection if none yet, or if the prior
        // selection isn't in the new generation order.
        const sel = nextSelected[stepId];
        if (!sel || !state.generationOrder.includes(sel)) {
          nextSelected[stepId] =
            state.generationOrder[state.generationOrder.length - 1] ?? "";
          if (!nextSelected[stepId]) delete nextSelected[stepId];
        }
      }
      return { itemReviewState: next, selectedItem: nextSelected };
    }),
  addItemReady: (stepId, itemId, payload, pausedSubStepId) =>
    set((s) => {
      const existing = s.itemReviewState[stepId] ?? emptyClient;
      const generationOrder = existing.generationOrder.includes(itemId)
        ? existing.generationOrder
        : [...existing.generationOrder, itemId];
      const partialResults = { ...existing.partialResults, [itemId]: payload };
      const itemStatus = { ...existing.itemStatus };
      delete itemStatus[itemId];
      const itemVersion = {
        ...existing.itemVersion,
        [itemId]: (existing.itemVersion[itemId] ?? 0) + 1,
      };
      const updated: ItemReviewClient = {
        ...existing,
        generationOrder,
        partialResults,
        itemStatus,
        itemVersion,
        pausedSubStepId: pausedSubStepId ?? existing.pausedSubStepId,
      };
      const selectedItem = { ...s.selectedItem };
      // Auto-select the most-recent item so the user sees what just
      // landed without an extra click. Doesn't override an explicit
      // user selection on a DIFFERENT step.
      selectedItem[stepId] = itemId;
      return {
        itemReviewState: { ...s.itemReviewState, [stepId]: updated },
        selectedItem,
      };
    }),
  setItemProgress: (stepId, itemId, status) =>
    set((s) => {
      const existing = s.itemReviewState[stepId] ?? emptyClient;
      const itemStatus = { ...existing.itemStatus };
      if (status === "completed") {
        // The slot_item_ready event will land next; drop the ephemeral
        // status now so the UI doesn't briefly show a stale "started".
        delete itemStatus[itemId];
      } else {
        itemStatus[itemId] = status;
      }
      const updated: ItemReviewClient = { ...existing, itemStatus };
      return {
        itemReviewState: { ...s.itemReviewState, [stepId]: updated },
      };
    }),
  markItemReviewed: (stepId, itemId) =>
    set((s) => {
      const existing = s.itemReviewState[stepId];
      if (!existing) return s;
      const updated: ItemReviewClient = {
        ...existing,
        reviewed: { ...existing.reviewed, [itemId]: true },
        // A user-driven review clears any pending needs-re-review flag.
        needsReReview: clearKey(existing.needsReReview, itemId),
      };
      return {
        itemReviewState: { ...s.itemReviewState, [stepId]: updated },
      };
    }),
  markItemNeedsReReview: (stepId, itemId) =>
    set((s) => {
      const existing = s.itemReviewState[stepId];
      if (!existing) return s;
      const updated: ItemReviewClient = {
        ...existing,
        needsReReview: { ...existing.needsReReview, [itemId]: true },
        reviewed: clearKey(existing.reviewed, itemId),
      };
      return {
        itemReviewState: { ...s.itemReviewState, [stepId]: updated },
      };
    }),
  setSelectedItem: (stepId, itemId) =>
    set((s) => ({
      selectedItem: { ...s.selectedItem, [stepId]: itemId },
    })),
}));

function clearKey<K extends string>(
  map: Record<K, boolean>,
  key: K
): Record<K, boolean> {
  if (!(key in map)) return map;
  const next = { ...map };
  delete next[key];
  return next;
}

/** Compute the effective badge state for an item given the store state. */
export function badgeStateFor(
  client: ItemReviewClient | undefined,
  itemId: string
): ItemBadgeState {
  if (!client) return "queued";
  if (client.itemStatus[itemId] === "failed") return "failed";
  if (client.itemStatus[itemId] === "started") return "generating";
  const hasPayload = itemId in client.partialResults;
  if (!hasPayload) return "queued";
  if (client.needsReReview[itemId]) return "updated";
  if (client.reviewed[itemId]) return "reviewed";
  return "needs_review";
}
