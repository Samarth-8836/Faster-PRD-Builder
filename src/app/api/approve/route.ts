import { NextRequest } from "next/server";
import { log } from "@/lib/logging";
import { makeSSEResponse } from "@/lib/streaming";
import {
  SessionBusyError,
  WrongPhaseError,
  getSessionManager,
} from "@/lib/session-manager";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface ApproveBody {
  sessionId?: string;
  /** M14: when present and the session is in `review:item` state, this
   *  approves the named item and resumes the paused fanout to the next
   *  item (or finalizes the step if it was the last). When absent OR
   *  the session is in `review` (step-level), behaves as the existing
   *  step-level approve. */
  itemId?: string;
}

export async function POST(req: NextRequest) {
  let body: ApproveBody;
  try {
    body = (await req.json()) as ApproveBody;
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!body.sessionId) {
    return Response.json({ error: "sessionId is required" }, { status: 400 });
  }
  const sessionId = body.sessionId;
  const itemId = body.itemId;

  const manager = getSessionManager();

  log.info("api:approve", sessionId, "received approve request", { itemId });

  return makeSSEResponse(async (sse) => {
    sse.setSessionId(sessionId);
    try {
      await manager.approve({ sessionId, sse, signal: req.signal, itemId });
    } catch (err: unknown) {
      if (err instanceof SessionBusyError) sse.error(err.message, err.code);
      else if (err instanceof WrongPhaseError) sse.error(err.message, err.code);
      else sse.error(err instanceof Error ? err.message : String(err));
    } finally {
      sse.complete();
    }
  });
}
