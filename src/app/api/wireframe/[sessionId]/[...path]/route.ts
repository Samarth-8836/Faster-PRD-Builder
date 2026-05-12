import { NextRequest } from "next/server";
import { formatDataJs } from "@/lib/operations/format-helpers";
import { getPipeline } from "@/lib/pipeline/configs";
import { getStorage } from "@/lib/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface RouteParams {
  params: Promise<{ sessionId: string; path: string[] }>;
}

/**
 * Serves files from the session's wireframe fileset slot. Used as the
 * iframe src target for the Wireframe tab AND (M14.4) for per-screen
 * iframes mounted in the bottom-50% PerItemTabPanel during the
 * wireframeHtml.screens fanout walk.
 *
 * Resolution order:
 *   1. session.slots[wireframeFiles].files[path] (post-reduce, the
 *      final clickable site)
 *   2. session.itemReviewState[wireframeHtml].partialResults[screenId]
 *      for "<screenId>.html" requests during the walk
 *   3. formatDataJs(session.slots[wireframeData].data) for "data.js"
 *      during the walk
 *
 * The iframe runs with `sandbox="allow-scripts"` (no allow-same-origin),
 * so cross-origin restrictions don't matter for this responder — we just
 * return the bytes with a sensible Content-Type.
 */
export async function GET(_req: NextRequest, ctx: RouteParams) {
  const { sessionId, path } = await ctx.params;
  if (!sessionId) {
    return new Response("Missing sessionId", { status: 400 });
  }
  if (!path || path.length === 0) {
    return new Response("Missing path", { status: 400 });
  }

  const filename = path.join("/");
  if (filename.includes("..") || filename.startsWith("/")) {
    return new Response("Invalid path", { status: 400 });
  }

  const session = await getStorage().getSession(sessionId);
  if (!session) {
    return new Response("Session not found", { status: 404 });
  }
  const pipeline = getPipeline(session.pipelineId);
  // Find the first fileset slot in the pipeline. PRD has wireframeFiles;
  // pipelines without a fileset slot can't serve through this route.
  const filesetSlot = pipeline.slots.find((s) => s.kind === "fileset");
  if (!filesetSlot) {
    return new Response(
      `Pipeline ${pipeline.id} has no fileset artifact to serve`,
      { status: 404 }
    );
  }

  // 1. Final fileset (post-reduce). Standard path — the wireframe is
  //    locked in and all files are present.
  const slot = session.slots[String(filesetSlot.id)];
  if (slot && slot.kind === "fileset" && slot.files[filename] !== undefined) {
    return serve(slot.files[filename]!, filename);
  }

  // 2. M14.4: per-screen partial during wireframeHtml.screens walk.
  //    The fanout produces screen HTMLs one at a time into
  //    itemReviewState.partialResults; the iframe in the bottom panel
  //    requests them via this route before the wireframeFiles slot
  //    reduces.
  const htmlMatch = filename.match(/^([a-z][a-z0-9-]*)\.html$/i);
  if (htmlMatch) {
    const screenId = htmlMatch[1]!.toLowerCase();
    // Look up via the pipeline's perItemSlots config so we don't
    // hard-code the step id. Multiple iframe-renderer slots could
    // exist in principle.
    const perItem = pipeline.ui?.perItemSlots;
    if (perItem) {
      for (const cfg of Object.values(perItem)) {
        if (cfg.renderer !== "iframe") continue;
        const partial =
          session.itemReviewState?.[String(cfg.sourceStepId)]?.partialResults?.[
            screenId
          ];
        if (typeof partial === "string" && partial.length > 0) {
          return serve(partial, filename);
        }
      }
    }
  }

  // 3. M14.4: data.js during the walk. The wireframeData step ran
  //    before wireframeHtml.screens started, so the data slot is
  //    populated. Re-format it on demand.
  if (filename === "data.js") {
    // Identify the wireframeData slot via the pipeline config — PRD
    // declares one json slot dedicated to it.
    const jsonSlots = pipeline.slots.filter((s) => s.kind === "json");
    for (const s of jsonSlots) {
      const dataSlot = session.slots[String(s.id)];
      if (dataSlot && dataSlot.kind === "json") {
        // formatDataJs is typed for DummyData (PRD's shape); cast at
        // the boundary. Other pipelines that introduce iframe-rendered
        // filesets would supply their own data.js shape via reduce —
        // this fallback only fires for PRD's known shape.
        const text = formatDataJs(
          dataSlot.data as Parameters<typeof formatDataJs>[0]
        );
        return serve(text, filename);
      }
    }
  }

  return new Response(`File not found: ${filename}`, { status: 404 });
}

function serve(content: string, filename: string): Response {
  return new Response(content, {
    status: 200,
    headers: {
      "Content-Type": contentTypeFor(filename),
      // Always serve fresh — version bumps on regeneration and the iframe
      // reload key in the viewer assumes no caching.
      "Cache-Control": "no-store",
      // Prevent MIME sniffing.
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function contentTypeFor(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".html") || lower.endsWith(".htm")) {
    return "text/html; charset=utf-8";
  }
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) {
    return "application/javascript; charset=utf-8";
  }
  if (lower.endsWith(".css")) return "text/css; charset=utf-8";
  if (lower.endsWith(".json")) return "application/json; charset=utf-8";
  return "text/plain; charset=utf-8";
}
