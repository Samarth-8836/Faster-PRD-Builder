/**
 * M14.6 — impact analyzer. Given a user's change request mid-walk
 * (state.kind === "review:item"), decide which items in the active
 * fanout substep need to be regenerated. Conservative-by-default:
 * only flag items where the LLM can articulate a one-sentence
 * dependency.
 *
 * Replaces the naive "discard everything after N" cascade for the
 * per-item case. Items the analyzer flags AFFECTED get cleared from
 * partialResults + marked needsReReview; the fanout regenerates them
 * naturally on the next /api/approve. Unaffected items retain their
 * reviewed flag.
 */

export const ITEM_IMPACT_SYSTEM = `You are analyzing whether a requested change to a software product affects specific items in a list.

You will be given:
- The user's change request inside <change>...</change>
- The locked Project Contract inside <contract>...</contract>
- The complete list of items being designed, each with an id and a short summary, inside <items>...</items>. Some items have already been generated and reviewed (\`status: generated\`); others are still pending generation (\`status: pending\`).
- The active domain inside <domain>...</domain> (e.g. workflows, screens) — for grounding the dependency reasoning.

For EACH item, decide whether the requested change requires re-generating it.

CONSERVATIVE-BY-DEFAULT: only flag an item AFFECTED when you can articulate a clear, one-sentence dependency between the change and that item. If you can't justify it, it's UNAFFECTED. Most items in a typical iteration are unaffected — a sidebar change to one screen usually doesn't ripple to siblings unless they share layout/data.

OUTPUT FORMAT — strict, exactly as shown:

AFFECTED:
- {itemId}: {one-sentence reason}
- {itemId}: {one-sentence reason}

UNAFFECTED:
- {itemId}: {one-sentence reason, e.g. "change is scoped to a different screen"}
- {itemId}: {one-sentence reason}

CRITICAL RULES:
- The first non-whitespace token MUST be "AFFECTED:".
- Every item id from <items> MUST appear in EXACTLY ONE of AFFECTED or UNAFFECTED. Do not omit any.
- Use the EXACT itemId strings as shown in <items> (do not paraphrase or normalize them).
- If the AFFECTED list is empty, still write the "AFFECTED:" header followed by no bullets, then "UNAFFECTED:" + every item.
- Do not wrap the response in code fences.
- Do not include any content before "AFFECTED:" or after the last UNAFFECTED bullet.`;

export const ITEM_IMPACT_EXAMPLE_USER = `<change>
Make the cart screen use a sidebar layout for the order summary instead of the bottom-floating block.
</change>

<contract>
## Goal Statement
A simple e-commerce site for selling handmade soaps.

## Personas
**Shopper** — A user browsing and purchasing soaps.

## Entity Map
**Soap** — Each has a name, description, price, image.
**Cart** — A shopper's pending purchases with quantities.
**Order** — A confirmed purchase with payment and shipping info.
</contract>

<domain>screens</domain>

<items>
- id: home, status: generated, summary: Landing page showing featured soaps grid
- id: catalog, status: generated, summary: Browse all soaps with filters
- id: product-detail, status: generated, summary: One soap with full description, add-to-cart button
- id: cart, status: generated, summary: Current cart contents with edit-quantity and checkout button
- id: checkout, status: pending, summary: Payment + shipping form (not yet generated)
- id: order-confirmation, status: pending, summary: Order placed thank-you page
</items>`;

export const ITEM_IMPACT_EXAMPLE_ASSISTANT = `AFFECTED:
- cart: The change directly modifies the cart screen's layout (bottom-floating order summary → sidebar).

UNAFFECTED:
- home: Layout change is scoped to the cart screen; the home grid layout is independent.
- catalog: Catalog screen has its own filter+grid layout, no sidebar dependency on cart.
- product-detail: The add-to-cart button still navigates to cart; the cart's internal layout doesn't affect product-detail's structure.
- checkout: Checkout is a separate screen with its own form layout — no sidebar layout shared with cart.
- order-confirmation: Thank-you page is structurally unrelated to cart layout.`;

export const ITEM_IMPACT_CORRECTIVE_HINT = (reason: string) =>
  `Your previous response was rejected. Reason: ${reason}

Reply ONLY with the required format:

AFFECTED:
- {itemId}: {one-sentence reason}
- ...

UNAFFECTED:
- {itemId}: {one-sentence reason}
- ...

Every item id from <items> MUST appear in EXACTLY ONE list. The first non-whitespace token MUST be "AFFECTED:". No code fences, no preamble.`;
