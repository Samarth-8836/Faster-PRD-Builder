"use client";

import type { ItemBadgeState } from "@/stores/document";

interface Props {
  state: ItemBadgeState;
  /** Render the icon-only compact variant (default) or the chip
   *  variant with text label. Tab strips use compact; full chips
   *  (e.g. PhaseIndicator) use labeled. */
  variant?: "compact" | "labeled";
}

const META: Record<
  ItemBadgeState,
  { icon: string; label: string; classes: string; pulse?: boolean }
> = {
  generating: {
    icon: "⏳",
    label: "Generating",
    classes: "border-blue-700 bg-blue-900/40 text-blue-200",
    pulse: true,
  },
  queued: {
    icon: "○",
    label: "Queued",
    classes: "border-neutral-800 text-neutral-500",
  },
  needs_review: {
    icon: "●",
    label: "Needs review",
    classes: "border-amber-700 bg-amber-900/30 text-amber-200",
  },
  reviewed: {
    icon: "✓",
    label: "Reviewed",
    classes: "border-emerald-700 bg-emerald-900/40 text-emerald-300",
  },
  updated: {
    icon: "⚠",
    label: "Updated since review",
    classes: "border-orange-700 bg-orange-900/30 text-orange-200",
  },
  failed: {
    icon: "✗",
    label: "Failed",
    classes: "border-red-800 bg-red-950/40 text-red-300",
  },
};

export function ItemStatusBadge({ state, variant = "compact" }: Props) {
  const m = META[state];
  if (variant === "compact") {
    return (
      <span
        title={m.label}
        aria-label={m.label}
        className={`inline-flex h-4 w-4 items-center justify-center rounded text-[10px] border ${m.classes} ${m.pulse ? "animate-pulse" : ""}`}
      >
        <span aria-hidden>{m.icon}</span>
      </span>
    );
  }
  return (
    <span
      className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium ${m.classes}`}
    >
      <span aria-hidden className={m.pulse ? "animate-pulse" : ""}>
        {m.icon}
      </span>
      <span>{m.label}</span>
    </span>
  );
}
