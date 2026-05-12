"use client";

import { tryGetPipeline } from "@/lib/pipeline/configs";
import type { PipelineConfig } from "@/lib/pipeline/types";
import type { SessionLifecycle } from "@/lib/pipeline/state";
import type { StreamEvent } from "@/lib/streaming";
import { useChatStore } from "@/stores/chat";
import { useDocumentStore } from "@/stores/document";
import { useSessionStore } from "@/stores/session";

/** Step id -> the slot id that step's review tab should display.
 *  Used to keep the active document tab in sync with the lifecycle so
 *  the user is always looking at the artifact relevant to their current
 *  approve gate (especially after a restore-from-suspended, where every
 *  slot's `setSlot` would otherwise leave the tab pinned to whichever
 *  slot was set last). */
function stepTabSlotMap(
  pipeline: PipelineConfig
): Record<string, string> {
  return Object.fromEntries(
    pipeline.steps.map((s) => [String(s.id), String(s.produces[0])] as const)
  );
}

/** For `review:item` states, find the top-tab slot id to surface. Most
 *  pipelines just want the step's own first produced slot (workflow's
 *  detail substep → workflowMap top-tab). The `perItemSlots` config
 *  enables cross-step mapping (wireframeHtml's screens substep →
 *  screenInventory top-tab in M14.4). */
function tabSlotForReviewItem(
  pipeline: PipelineConfig,
  stepIdStr: string
): string | undefined {
  const perItemSlots = pipeline.ui?.perItemSlots;
  if (perItemSlots) {
    for (const [topTabSlotId, cfg] of Object.entries(perItemSlots)) {
      if (String(cfg.sourceStepId) === stepIdStr) return topTabSlotId;
    }
  }
  const step = pipeline.steps.find((s) => String(s.id) === stepIdStr);
  return step?.produces[0] ? String(step.produces[0]) : undefined;
}

/** Switch the active tab to match the lifecycle state, when the tab's
 *  slot is finalized on the client. No-op if the slot isn't ready or
 *  the lifecycle doesn't map to a tab (phase1 / phase1_complete / running). */
function syncActiveTabToState(
  state: SessionLifecycle,
  pipelineId: string
): void {
  const pipeline = tryGetPipeline(pipelineId);
  if (!pipeline) return;
  const tabMap = stepTabSlotMap(pipeline);
  let slotId: string | undefined;
  if (state.kind === "review") {
    slotId = tabMap[String(state.stepId)];
  } else if (state.kind === "review:item") {
    slotId = tabSlotForReviewItem(pipeline, String(state.stepId));
  } else if (state.kind === "complete") {
    // At complete, show the final artifact (last step in topo order).
    const lastStep = pipeline.steps[pipeline.steps.length - 1];
    if (lastStep) slotId = tabMap[String(lastStep.id)];
  }
  if (!slotId) return;
  const doc = useDocumentStore.getState();
  // review:item may fire BEFORE the source step's outer slot has been
  // finalized (the fanout reduces to that slot only after the last item
  // is approved). Allow the routing in that case so the bottom panel
  // becomes visible immediately.
  if (state.kind === "review:item" || doc.slots[slotId]?.finalized) {
    doc.setActiveTab(slotId);
  }
}

interface SendMessageInput {
  message: string;
  sessionId?: string;
}

export async function sendChatMessage(input: SendMessageInput): Promise<void> {
  const chat = useChatStore.getState();
  const doc = useDocumentStore.getState();
  const session = useSessionStore.getState();

  if (!input.sessionId) {
    chat.reset();
    doc.reset();
  }
  // Each new message clears any previous drift / preview state — the
  // user's about to issue something new, the prior banner is no longer
  // the latest signal.
  session.setDrift(null);
  session.setPendingPreview(null);
  chat.appendUser(input.message);
  chat.setPendingAssistant("");
  chat.setStreaming(true);

  // For the first message of a new session, forward the user-chosen
  // pipelineId from the picker. The server creates the session with
  // that pipeline. After meta arrives, `current.pipelineId` is the
  // canonical source — the draft is cleared.
  const draftPipelineId = !input.sessionId ? session.draftPipelineId : null;

  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: input.message,
        sessionId: input.sessionId,
        pipelineId: draftPipelineId,
      }),
    });

    if (!response.ok || !response.body) {
      const detail = await response.text().catch(() => "");
      throw new Error(`Chat request failed (${response.status}): ${detail.slice(0, 200)}`);
    }

    await consumeSSE(response.body, dispatch);
    // Clear the draft pipelineId once the session is created — the
    // server's meta event set current.pipelineId, which is the
    // authoritative source going forward.
    if (draftPipelineId) {
      useSessionStore.getState().setDraftPipelineId(null);
    }
  } finally {
    useChatStore.getState().finalizePending();
    useChatStore.getState().setStreaming(false);
  }
}

export async function validatePhase1(sessionId: string): Promise<void> {
  const chat = useChatStore.getState();
  useSessionStore.getState().setDrift(null);
  chat.setStreaming(true);

  try {
    const response = await fetch("/api/phase/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId }),
    });

    if (!response.ok || !response.body) {
      const detail = await response.text().catch(() => "");
      throw new Error(
        `Validate request failed (${response.status}): ${detail.slice(0, 200)}`
      );
    }
    await consumeSSE(response.body, dispatch);
  } finally {
    useChatStore.getState().setStreaming(false);
  }
}

export async function approve(
  sessionId: string,
  opts?: { itemId?: string }
): Promise<void> {
  const chat = useChatStore.getState();
  useSessionStore.getState().setDrift(null);
  chat.setStreaming(true);
  try {
    const response = await fetch("/api/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, itemId: opts?.itemId }),
    });
    if (!response.ok || !response.body) {
      const detail = await response.text().catch(() => "");
      throw new Error(`Approve failed (${response.status}): ${detail.slice(0, 200)}`);
    }
    await consumeSSE(response.body, dispatch);
  } finally {
    useChatStore.getState().setStreaming(false);
  }
}

export async function confirmCascade(sessionId: string): Promise<void> {
  const chat = useChatStore.getState();
  // Drop the pending preview banner immediately — the server is about to
  // start streaming progress events, and the banner is no longer the
  // active "what should I do next" prompt.
  useSessionStore.getState().setPendingPreview(null);
  chat.setStreaming(true);
  try {
    const response = await fetch("/api/cascade/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, action: "confirm" }),
    });
    if (!response.ok || !response.body) {
      const detail = await response.text().catch(() => "");
      throw new Error(
        `Confirm failed (${response.status}): ${detail.slice(0, 200)}`
      );
    }
    await consumeSSE(response.body, dispatch);
  } finally {
    useChatStore.getState().setStreaming(false);
  }
}

export async function cancelCascade(sessionId: string): Promise<void> {
  // Server side is fire-and-forget (204). Drop the local banner first so
  // the UI feels instant; if the network call fails the worst case is
  // the server keeps the plan in-memory until its TTL.
  useSessionStore.getState().setPendingPreview(null);
  await fetch("/api/cascade/confirm", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId, action: "cancel" }),
  });
}

export async function rollbackToPhase1(sessionId: string): Promise<void> {
  const chat = useChatStore.getState();
  chat.setStreaming(true);
  try {
    const response = await fetch("/api/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId }),
    });
    if (!response.ok || !response.body) {
      const detail = await response.text().catch(() => "");
      throw new Error(
        `Rollback failed (${response.status}): ${detail.slice(0, 200)}`
      );
    }
    await consumeSSE(response.body, dispatch);

    // Only run the cosmetic cleanup if the lifecycle actually transitioned
    // to phase1. If the server rejected the rollback (e.g. wrong state),
    // the SSE finished without a state event — `current.state` is whatever
    // it was before. Resetting + re-fetching in that case visually clears
    // the doc panel for an instant and then snaps back, looking like a
    // failed rollback that "undid itself" — which is the bug the user
    // reported in the M12.3 round of testing.
    const stateAfter = useSessionStore.getState().current?.state;
    if (stateAfter?.kind === "phase1") {
      const sessId = useSessionStore.getState().current?.id;
      useDocumentStore.getState().reset();
      if (sessId) await loadSession(sessId);
      useSessionStore.getState().setDrift(null);
      useSessionStore.getState().setPendingPreview(null);
    }
  } finally {
    useChatStore.getState().setStreaming(false);
  }
}

async function consumeSSE(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: StreamEvent) => void
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let sepIdx: number;
      while ((sepIdx = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, sepIdx);
        buffer = buffer.slice(sepIdx + 2);

        const dataLine = block.split("\n").find((l) => l.startsWith("data:"));
        if (!dataLine) continue;
        const payload = dataLine.slice("data:".length).trim();
        if (!payload) continue;

        let parsed: StreamEvent;
        try {
          parsed = JSON.parse(payload) as StreamEvent;
        } catch {
          continue;
        }
        onEvent(parsed);
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function dispatch(event: StreamEvent): void {
  const session = useSessionStore.getState();
  const chat = useChatStore.getState();
  const doc = useDocumentStore.getState();

  switch (event.type) {
    case "meta":
      session.setCurrent({
        id: event.sessionId,
        title: event.title,
        state: event.state,
        pipelineVersion: event.pipelineVersion,
        pipelineId: event.pipelineId,
      });
      session.upsert({
        id: event.sessionId,
        title: event.title,
        state: event.state,
        pipelineId: event.pipelineId,
        updatedAt: new Date().toISOString(),
      });
      syncActiveTabToState(event.state, event.pipelineId);
      return;
    case "chunk":
      chat.appendChunk(event.text);
      return;
    case "assistant_message":
      chat.setPendingAssistant(event.content);
      return;
    case "slot_delta":
      doc.appendDelta(event.slotId, event.text);
      return;
    case "slot":
      doc.setSlot(event.slotId, event.payload);
      // M14.9: clear the step's per-item bottom-panel mirror on the
      // CANONICAL slot emission — `event.partial` is set only by
      // progressive emissions (emitPartialSlotForStep during the walk)
      // which must NOT tear down the panel. The stage runner's
      // post-reduce setSlot emits with `partial: undefined`, signaling
      // the fanout finished and the panel can go away. Previously this
      // was inferred from a state-transition heuristic which broke
      // because every approve re-dispatches through running:<step>
      // before the next review:item pause.
      if (!event.partial) {
        const pipeline = tryGetPipeline(session.current?.pipelineId);
        if (pipeline) {
          for (const step of pipeline.steps) {
            if (String(step.produces[0]) === event.slotId) {
              doc.setItemReviewForStep(String(step.id), null);
            }
          }
        }
      }
      return;
    case "slot_cleared":
      doc.clearSlot(event.slotId);
      return;
    case "slot_item_ready":
      doc.addItemReady(
        event.stepId,
        event.itemId,
        event.payload,
        event.subStepId
      );
      return;
    case "slot_item_progress":
      doc.setItemProgress(event.stepId, event.itemId, event.status);
      return;
    case "slot_item_marked":
      if (event.status === "reviewed") {
        doc.markItemReviewed(event.stepId, event.itemId);
      } else if (event.status === "needs_re_review") {
        doc.markItemNeedsReReview(event.stepId, event.itemId);
      } else if (event.status === "updated") {
        // M14.6 will fire this when the impact analyzer regenerates an
        // item; treat the same as needs_re_review for UI purposes.
        doc.markItemNeedsReReview(event.stepId, event.itemId);
      }
      return;
    case "progress":
      if (event.status === "completed" && event.note) {
        chat.appendSystem(event.note);
      } else if (event.status === "failed" && event.note) {
        chat.appendSystem(`${event.op} failed: ${event.note}`);
      }
      return;
    case "state":
      if (session.current) {
        const currentPipelineId = session.current.pipelineId;
        session.setCurrent({
          ...session.current,
          state: event.state,
        });
        session.upsert({
          id: session.current.id,
          title: session.current.title,
          state: event.state,
          pipelineId: currentPipelineId,
          updatedAt: new Date().toISOString(),
        });
        // Each lifecycle transition repoints the visible tab to the
        // step's produced slot. Without this, restore-from-suspended
        // leaves the tab on the last setSlot target (typically
        // wireframeFiles), making it look like the user fast-forwarded
        // when really the lifecycle is at review:workflow.
        syncActiveTabToState(event.state, currentPipelineId);
        // M14.7: when entering review:item, pin the bottom-tab
        // selection to the paused item. addItemReady previously
        // overwrote selectedItem on each slot_item_ready (including
        // lookahead-harvested ones), leaving selected on the
        // last-harvested item — which isn't the paused item, so
        // `isPausedHere` failed and the Mark-reviewed button was
        // disabled.
        if (event.state.kind === "review:item") {
          doc.setSelectedItem(
            String(event.state.stepId),
            event.state.itemId
          );
        }
        // M14.9: per-item state cleanup is driven by the canonical
        // slot event (see the `slot` case above) — the state-event
        // heuristic in M14.7 over-cleared on the intermediate
        // running:<sameStep> transition that every re-dispatch
        // emits, wiping the tab strip down to the most recent item.
      }
      return;
    case "validation_result": {
      const text = formatValidationResult(event);
      chat.appendSystem(text);
      return;
    }
    case "drift":
      session.setDrift({
        classification: event.classification,
        driftType: event.driftType,
        reason: event.reason,
        scope: event.scope,
      });
      return;
    case "cascade_preview":
      session.setPendingPreview({
        description: event.description,
        preview: event.preview,
      });
      return;
    case "error":
      chat.appendSystem(`Error: ${event.message}`);
      return;
    case "complete":
      chat.setStreaming(false);
      return;
  }
}

function formatValidationResult(event: {
  status: "PASS" | "FAIL";
  issues: string[];
  suggestions: string[];
}): string {
  if (event.status === "PASS") {
    return "Phase 1 validated. Starting Phase 2 design...";
  }
  const lines = ["Phase 1 validation failed.", "", "Issues:"];
  for (const issue of event.issues) lines.push(`- ${issue}`);
  lines.push("", "Suggestions:");
  for (const s of event.suggestions) lines.push(`- ${s}`);
  return lines.join("\n");
}

export async function refreshSessionList(): Promise<void> {
  const res = await fetch("/api/sessions");
  if (!res.ok) return;
  const data = (await res.json()) as { sessions: import("@/lib/storage").SessionSummary[] };
  useSessionStore.getState().setList(data.sessions);
}

export async function loadSession(id: string): Promise<void> {
  const res = await fetch(`/api/sessions/${id}`);
  if (!res.ok) return;
  const data = (await res.json()) as { session: import("@/lib/storage").Session };
  const s = data.session;

  useSessionStore.getState().setCurrent({
    id: s.id,
    title: s.title,
    state: s.state,
    pipelineVersion: s.pipelineVersion ?? 1,
    pipelineId: s.pipelineId,
  });
  useSessionStore.getState().setDrift(null);
  useSessionStore.getState().setPendingPreview(null);
  useChatStore.getState().setMessages(s.chat);

  const doc = useDocumentStore.getState();
  doc.reset();
  for (const [slotId, payload] of Object.entries(s.slots)) {
    doc.setSlot(slotId, payload);
  }
  // M14: hydrate per-item review state. The server persists
  // itemReviewState across requests (so a reload mid-pause survives);
  // we wrap each entry with empty ephemeral `itemStatus` and
  // `itemVersion` maps (M14.4 — never persisted, client-side only).
  // Items already in partialResults get a default version of 1 so
  // the iframe cache-buster has a value to work with.
  if (s.itemReviewState) {
    for (const [stepId, persisted] of Object.entries(s.itemReviewState)) {
      const itemVersion: Record<string, number> = {};
      for (const id of Object.keys(persisted.partialResults)) {
        itemVersion[id] = 1;
      }
      doc.setItemReviewForStep(stepId, {
        ...persisted,
        itemStatus: {},
        itemVersion,
      });
    }
  }
  // Tab follows lifecycle on session load: pick the slot relevant to
  // the current state (review:X -> X's slot, complete -> last-step slot).
  // Falls back to the drift anchor for phase1 / phase1_complete /
  // running states where there's no obvious "current" tab.
  syncActiveTabToState(s.state, s.pipelineId);
  if (
    s.state.kind === "phase1" ||
    s.state.kind === "phase1_complete" ||
    s.state.kind === "running"
  ) {
    const pipeline = tryGetPipeline(s.pipelineId);
    const anchor =
      (pipeline ? String(pipeline.driftAnchor) : Object.keys(s.slots)[0]) ??
      Object.keys(s.slots)[0];
    if (anchor) doc.setActiveTab(anchor);
  }
}
