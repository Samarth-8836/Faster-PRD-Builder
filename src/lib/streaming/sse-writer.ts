import { log, summarizeSlot, summarizeText } from "@/lib/logging";
import type { StreamEvent } from "./types";

/**
 * Server-side writer that emits typed events as Server-Sent Events.
 *
 * Wire format: each event is a single line `data: <json>\n\n`. The `event:`
 * field is omitted — the JSON payload carries `type` so a single handler can
 * dispatch on the client. `complete` events are followed by stream close.
 *
 * M14.10: each writer carries an optional `sessionId` set by the API
 * route once `meta` is emitted. Notable events (state, slot, slot_item_*,
 * progress, drift, error) get logged so the dev server output traces the
 * full SSE wire.
 */
export class SSEWriter {
  private readonly encoder = new TextEncoder();
  private closed = false;
  private sessionId: string | null = null;

  constructor(private readonly controller: ReadableStreamDefaultController<Uint8Array>) {}

  /** Set the sessionId for log correlation. Idempotent; usually called
   *  when the first `meta` event is emitted. */
  setSessionId(id: string): void {
    this.sessionId = id;
  }

  send(event: StreamEvent): void {
    if (this.closed) return;
    if (event.type === "meta" && "sessionId" in event) {
      this.sessionId = event.sessionId;
    }
    this.maybeLog(event);
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    this.controller.enqueue(this.encoder.encode(payload));
  }

  private maybeLog(event: StreamEvent): void {
    // Skip very-noisy token-streaming events to keep the log readable.
    if (event.type === "slot_delta") return;
    if (event.type === "slot_item_progress") return;
    if (event.type === "chunk") return;
    // Build a compact summary per event type.
    let action = `emit ${event.type}`;
    const data: Record<string, unknown> = {};
    switch (event.type) {
      case "state":
        data.state = event.state.kind;
        if ("stepId" in event.state) data.stepId = String(event.state.stepId);
        if ("itemId" in event.state) data.itemId = event.state.itemId;
        break;
      case "slot":
        data.slotId = event.slotId;
        data.summary = summarizeSlot(event.payload);
        if (event.partial) data.partial = true;
        break;
      case "slot_cleared":
        data.slotId = event.slotId;
        break;
      case "slot_item_ready":
        data.slotId = event.slotId;
        data.stepId = event.stepId;
        data.itemId = event.itemId;
        data.itemIndex = event.itemIndex;
        data.total = event.total;
        break;
      case "slot_item_marked":
        data.slotId = event.slotId;
        data.itemId = event.itemId;
        data.status = event.status;
        break;
      case "progress":
        data.op = event.op;
        data.status = event.status;
        if (event.note) data.note = summarizeText(event.note, 120);
        break;
      case "drift":
        data.classification = event.classification;
        data.driftType = event.driftType;
        break;
      case "cascade_preview":
        data.firstImpactStepId = event.preview.firstImpactStepId;
        data.affectedSteps = event.preview.affectedSteps;
        break;
      case "error":
        data.message = event.message;
        if (event.code) data.code = event.code;
        log.error("sse:emit", this.sessionId, action, data);
        return;
      case "complete":
        // fall-through
        break;
      default:
        // Other types (assistant_message, meta, etc.) — log type only.
        break;
    }
    log.info("sse:emit", this.sessionId, action, data);
  }

  error(message: string, code?: string): void {
    this.send({ type: "error", message, code });
  }

  complete(): void {
    if (this.closed) return;
    this.send({ type: "complete" });
    this.close();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.controller.close();
    } catch {
      // already closed by the runtime; ignore.
    }
  }

  isClosed(): boolean {
    return this.closed;
  }
}

export function makeSSEResponse(
  start: (writer: SSEWriter) => Promise<void> | void
): Response {
  let writer: SSEWriter;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      writer = new SSEWriter(controller);
      Promise.resolve(start(writer)).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        writer.error(message);
        writer.complete();
      });
    },
    cancel() {
      writer?.close();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
