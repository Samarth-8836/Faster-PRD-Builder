/**
 * M14.6 — parser for the impact analyzer's AFFECTED / UNAFFECTED
 * output. Returns the item ids classified into each bucket plus a
 * map of optional per-item reasons.
 *
 * Validation rule: the union of affected ∪ unaffected MUST cover
 * every input itemId — the prompt explicitly requires it. Failing
 * this check returns a parse failure so the executor retries with
 * the corrective hint.
 */

import { fail, ok, type ParseResult } from "./types";

export interface ItemImpactClassification {
  affected: string[];
  unaffected: string[];
  reasons: Record<string, string>;
}

/** Build a parser bound to a known set of expected item ids. The
 *  expected set is needed to validate completeness (the analyzer must
 *  classify every item). Returns a function compatible with the
 *  ParseResult interface used by `execute`. */
export function parseItemImpact(
  expectedIds: readonly string[]
): (text: string) => ParseResult<ItemImpactClassification> {
  const expected = new Set(expectedIds);
  return (input: string): ParseResult<ItemImpactClassification> => {
    const text = stripCodeFences(input).trim();
    if (!text) return fail("Item impact response was empty");

    // Find the AFFECTED: and UNAFFECTED: headers.
    const affectedIdx = text.search(/(^|\n)AFFECTED\s*:/i);
    if (affectedIdx === -1) {
      return fail('Missing "AFFECTED:" header (must be the first non-whitespace token)');
    }
    const unaffectedIdx = text.search(/(^|\n)UNAFFECTED\s*:/i);
    if (unaffectedIdx === -1) {
      return fail('Missing "UNAFFECTED:" header');
    }
    if (unaffectedIdx < affectedIdx) {
      return fail('"UNAFFECTED:" header appeared before "AFFECTED:"');
    }

    const affectedBody = text.slice(
      headerEnd(text, affectedIdx),
      unaffectedIdx
    );
    const unaffectedBody = text.slice(headerEnd(text, unaffectedIdx));

    const affected = parseBullets(affectedBody, expectedIds);
    const unaffected = parseBullets(unaffectedBody, expectedIds);

    const reasons: Record<string, string> = {};
    for (const { id, reason } of affected) reasons[id] = reason;
    for (const { id, reason } of unaffected) reasons[id] = reason;

    const affectedIds = affected.map((x) => x.id);
    const unaffectedIds = unaffected.map((x) => x.id);

    // Each id must be in the expected set and appear exactly once
    // across the union.
    const seen = new Set<string>();
    for (const id of [...affectedIds, ...unaffectedIds]) {
      if (!expected.has(id)) {
        return fail(
          `Item id "${id}" was classified but is not in the expected items list`
        );
      }
      if (seen.has(id)) {
        return fail(`Item id "${id}" appears in both AFFECTED and UNAFFECTED`);
      }
      seen.add(id);
    }
    for (const id of expected) {
      if (!seen.has(id)) {
        return fail(`Item id "${id}" was not classified (must appear in AFFECTED or UNAFFECTED)`);
      }
    }

    return ok({
      affected: affectedIds,
      unaffected: unaffectedIds,
      reasons,
    });
  };
}

function headerEnd(text: string, headerIdx: number): number {
  // Skip past "AFFECTED:" or "UNAFFECTED:" plus any trailing
  // whitespace on the same line.
  const nl = text.indexOf("\n", headerIdx);
  return nl === -1 ? text.length : nl + 1;
}

function parseBullets(
  body: string,
  expectedIds: readonly string[]
): { id: string; reason: string }[] {
  // Item ids may themselves contain colons (PRD's workflow fanout uses
  // ids of the form `detail:<idx>:<name>` — e.g. `detail:0:manage-a-task`).
  // The single-character split on the first colon used to misparse those
  // — the id captured was just `detail` and the rest of the real id leaked
  // into the reason. We now use the expected-id set: each bullet starts
  // with `- ` followed by exactly one expected id, then `:` + reason.
  // Sort expected ids longest-first to avoid a shorter id being a prefix
  // of a longer one (defensive — IDs are typically uniquely-prefixed).
  const sortedExpected = [...expectedIds].sort((a, b) => b.length - a.length);
  const lines = body.split(/\r?\n/);
  const out: { id: string; reason: string }[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (/^(AFFECTED|UNAFFECTED)\s*:/i.test(line)) continue; // header tail
    // Strip leading `- ` (or other bullet markers) — tolerate `*` and `•`.
    const dashStripped = line.replace(/^\s*[-*•]\s*/, "");
    if (dashStripped === line) continue; // not a bullet at all

    let matched: { id: string; reason: string } | null = null;
    for (const expected of sortedExpected) {
      if (!dashStripped.startsWith(expected)) continue;
      const after = dashStripped.slice(expected.length);
      // What follows the id must be a colon (with optional whitespace).
      const reasonMatch = after.match(/^\s*:\s*(.+?)\s*$/);
      if (!reasonMatch) continue;
      matched = { id: expected, reason: reasonMatch[1]! };
      break;
    }
    if (matched && matched.reason) out.push(matched);
  }
  return out;
}

function stripCodeFences(text: string): string {
  const fenceWrap = text.match(/^\s*```[\w-]*\n([\s\S]*?)\n```\s*$/);
  return fenceWrap ? fenceWrap[1]! : text;
}
