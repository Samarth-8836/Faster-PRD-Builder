/**
 * M14.1 — lifecycle transitions for the new `review:item` variant.
 *
 * The fanout pause/resume behavior itself (engine.runStep returning a
 * paused result, runner skipping items in priorResults, etc.) is
 * exercised end-to-end by the manual smoke in `docs/m14.1-manual-tests.md`.
 * This file proves the transition matrix is sound — no orphan states,
 * no rejected legitimate paths.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { canTransition, describe as describeLifecycle } from "../state.ts";
import { stepId, type StepId } from "../types.ts";
import { FIXTURE_PIPELINE, FIXTURE_STEP_IDS } from "./fixture.ts";

const WORKFLOW: StepId = FIXTURE_STEP_IDS.workflow;
const SCREEN: StepId = FIXTURE_STEP_IDS.screen;

describe("M14.1 — review:item lifecycle transitions", () => {
  it("running → review:item (same step) is allowed", () => {
    const ok = canTransition(
      { kind: "running", stepId: WORKFLOW },
      {
        kind: "review:item",
        stepId: WORKFLOW,
        itemId: "wf-1",
        itemIndex: 0,
        total: 3,
      },
      FIXTURE_PIPELINE
    );
    assert.equal(ok, true);
  });

  it("running → review:item with different stepId is rejected", () => {
    const ok = canTransition(
      { kind: "running", stepId: WORKFLOW },
      {
        kind: "review:item",
        stepId: SCREEN,
        itemId: "scr-1",
        itemIndex: 0,
        total: 2,
      },
      FIXTURE_PIPELINE
    );
    assert.equal(ok, false);
  });

  it("review:item → review:item (same step, next item) is allowed", () => {
    const ok = canTransition(
      {
        kind: "review:item",
        stepId: WORKFLOW,
        itemId: "wf-1",
        itemIndex: 0,
        total: 3,
      },
      {
        kind: "review:item",
        stepId: WORKFLOW,
        itemId: "wf-2",
        itemIndex: 1,
        total: 3,
      },
      FIXTURE_PIPELINE
    );
    assert.equal(ok, true);
  });

  it("review:item → review:item with a different stepId is rejected", () => {
    const ok = canTransition(
      {
        kind: "review:item",
        stepId: WORKFLOW,
        itemId: "wf-1",
        itemIndex: 0,
        total: 3,
      },
      {
        kind: "review:item",
        stepId: SCREEN,
        itemId: "scr-1",
        itemIndex: 0,
        total: 2,
      },
      FIXTURE_PIPELINE
    );
    assert.equal(ok, false);
  });

  it("review:item → review (same step, last item approved → step gate) is allowed", () => {
    const ok = canTransition(
      {
        kind: "review:item",
        stepId: WORKFLOW,
        itemId: "wf-3",
        itemIndex: 2,
        total: 3,
      },
      { kind: "review", stepId: WORKFLOW },
      FIXTURE_PIPELINE
    );
    assert.equal(ok, true);
  });

  it("review:item → running (engine arbitrates next step) is allowed", () => {
    const ok = canTransition(
      {
        kind: "review:item",
        stepId: WORKFLOW,
        itemId: "wf-3",
        itemIndex: 2,
        total: 3,
      },
      { kind: "running", stepId: SCREEN },
      FIXTURE_PIPELINE
    );
    assert.equal(ok, true);
  });

  it("review:item → phase1 (rollback escape hatch) is always allowed", () => {
    const ok = canTransition(
      {
        kind: "review:item",
        stepId: WORKFLOW,
        itemId: "wf-1",
        itemIndex: 0,
        total: 3,
      },
      { kind: "phase1" },
      FIXTURE_PIPELINE
    );
    assert.equal(ok, true);
  });

  it("review:item → complete (terminal step, last item approved) is allowed", () => {
    const ok = canTransition(
      {
        kind: "review:item",
        stepId: WORKFLOW,
        itemId: "wf-1",
        itemIndex: 0,
        total: 1,
      },
      { kind: "complete" },
      FIXTURE_PIPELINE
    );
    assert.equal(ok, true);
  });

  it("review:item → phase1_complete is rejected (no path)", () => {
    const ok = canTransition(
      {
        kind: "review:item",
        stepId: WORKFLOW,
        itemId: "wf-1",
        itemIndex: 0,
        total: 3,
      },
      { kind: "phase1_complete" },
      FIXTURE_PIPELINE
    );
    assert.equal(ok, false);
  });
});

describe("M14.1 — describe(review:item)", () => {
  it("renders item index, total, itemId, and stepId", () => {
    const text = describeLifecycle({
      kind: "review:item",
      stepId: stepId("workflow"),
      itemId: "checkout-flow",
      itemIndex: 2,
      total: 5,
    });
    // Index is shown 1-based for users.
    assert.match(text, /3\/5/);
    assert.match(text, /checkout-flow/);
    assert.match(text, /workflow/);
  });
});
