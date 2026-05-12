"use client";

import { useEffect, useRef, useState } from "react";

/** Globally one-time mermaid.initialize() call. Mermaid's API is
 *  stateful — calling initialize more than once warns and re-applies
 *  config, which causes flicker. */
let initialized = false;
let cachedMermaid: typeof import("mermaid").default | null = null;

async function loadMermaid(): Promise<typeof import("mermaid").default> {
  if (cachedMermaid) return cachedMermaid;
  const mod = await import("mermaid");
  cachedMermaid = mod.default;
  if (!initialized) {
    cachedMermaid.initialize({
      startOnLoad: false,
      theme: "dark",
      securityLevel: "strict",
      themeVariables: {
        background: "#0a0a0a",
        primaryColor: "#1e293b",
        primaryTextColor: "#e2e8f0",
        primaryBorderColor: "#475569",
        lineColor: "#64748b",
        secondaryColor: "#0f172a",
        tertiaryColor: "#0f172a",
        mainBkg: "#1e293b",
        nodeBorder: "#475569",
        clusterBkg: "#0f172a",
        clusterBorder: "#334155",
        edgeLabelBackground: "#0a0a0a",
        tertiaryTextColor: "#cbd5e1",
      },
      flowchart: { useMaxWidth: true, htmlLabels: true, curve: "basis" },
      sequence: { useMaxWidth: true },
    });
    initialized = true;
  }
  return cachedMermaid;
}

let idCounter = 0;

interface Props {
  chart: string;
}

/** Lazy-loaded mermaid renderer. The `mermaid` package is ~600KB
 *  minified; it's pulled in via dynamic import the first time a
 *  Mermaid component mounts (e.g., when the user opens a workflow
 *  tab). Sessions that never open a mermaid view never pay the cost. */
export function Mermaid({ chart }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [rendered, setRendered] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setRendered(false);
    setError(null);

    (async () => {
      try {
        const mermaid = await loadMermaid();
        if (cancelled) return;
        const id = `mermaid-${++idCounter}`;
        // Mermaid's render throws if the chart text is malformed.
        const { svg } = await mermaid.render(id, chart.trim());
        if (cancelled || !ref.current) return;
        ref.current.innerHTML = svg;
        setRendered(true);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [chart]);

  if (error) {
    return (
      <div className="my-3 rounded border border-red-900/60 bg-red-950/40 p-3 text-xs text-red-300">
        <div className="mb-2 font-semibold">Diagram render failed</div>
        <div className="mb-2 opacity-80">{error}</div>
        <pre className="overflow-x-auto rounded bg-neutral-950 p-2 text-[10px] text-red-200">
          {chart}
        </pre>
      </div>
    );
  }

  return (
    <div
      ref={ref}
      data-rendered={rendered ? "true" : "false"}
      className="mermaid-host my-3 flex w-full justify-center overflow-x-auto rounded border border-neutral-800 bg-neutral-950 p-3"
    />
  );
}
