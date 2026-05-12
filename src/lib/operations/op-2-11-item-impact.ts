/**
 * M14.6 — impact analyzer op. Wraps the phase2.item_impact LLM call
 * and parser. Used by the manager when the user iterates during a
 * `review:item` lifecycle: the analyzer decides which items in the
 * paused fanout substep need regeneration. Conservative-by-default
 * (the prompt says "only flag items where you can articulate a
 * dependency in one sentence"); fast model role since the call is
 * tight + structured.
 */

import { execute } from "./executor";
import { getPrompt } from "@/lib/prompts";
import {
  parseItemImpact,
  type ItemImpactClassification,
} from "@/lib/parsers";

export interface ItemSummary {
  id: string;
  /** "generated" if the item already has a parsed body in
   *  partialResults; "pending" otherwise. The analyzer uses this to
   *  prefer reviewing-known-state vs. forecasting. */
  status: "generated" | "pending";
  /** Short one-line description: the workflow name, screen purpose,
   *  etc. Optional — falls back to the id. */
  summary: string;
}

export interface ItemImpactInput {
  changeDescription: string;
  /** Drift anchor content (the locked Project Contract for PRD). */
  contract: string;
  /** A short tag describing the domain so the analyzer's reasoning
   *  has grounding (e.g., "workflows", "screens"). */
  domain: string;
  items: readonly ItemSummary[];
  signal?: AbortSignal;
}

export async function runItemImpactAnalysis(
  input: ItemImpactInput
): Promise<ItemImpactClassification> {
  const prompt = getPrompt("phase2.item_impact");
  const fewShot = prompt.fewShot ?? [];
  const itemsBlock = input.items
    .map(
      (it) =>
        `- id: ${it.id}, status: ${it.status}, summary: ${it.summary.trim()}`
    )
    .join("\n");
  const userMessage = `<change>
${input.changeDescription.trim()}
</change>

<contract>
${input.contract.trim()}
</contract>

<domain>${input.domain.trim()}</domain>

<items>
${itemsBlock}
</items>`;

  const expectedIds = input.items.map((it) => it.id);
  const parser = parseItemImpact(expectedIds);

  const { value } = await execute({
    system: prompt.system,
    messages: [
      ...fewShot.flatMap((ex) => [
        { role: "user" as const, content: ex.user },
        { role: "assistant" as const, content: ex.assistant },
      ]),
      { role: "user" as const, content: userMessage },
    ],
    parser,
    correctiveHint: prompt.correctiveHint,
    signal: input.signal,
    // Use fast model role — analysis is short, structured, and
    // benefits from latency over capability.
    role: "fast",
    maxAttempts: 2,
  });
  return value;
}
