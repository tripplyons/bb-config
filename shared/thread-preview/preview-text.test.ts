import assert from "node:assert/strict";
import test from "node:test";

import { plainPreviewText } from "./preview-text.ts";

test("plainPreviewText puts each reasoning heading on its own line", () => {
  // opencode joins GPT reasoning summary parts with no separator.
  assert.equal(
    plainPreviewText("**Analyzing markdown parsing flaws****Evaluating markdown regex handling edge cases**"),
    "Analyzing markdown parsing flaws\nEvaluating markdown regex handling edge cases",
  );
  // Codex-style summaries put a blank line between sections.
  assert.equal(
    plainPreviewText("**Reading files**\n\nI look at the\nconfig first.\n\n**Planning edits**\n\nThen I change it."),
    "Reading files I look at the config first.\nPlanning edits Then I change it.",
  );
  assert.equal(plainPreviewText("\n  **Only heading**  "), "Only heading");
});

test("plainPreviewText keeps other text on one line", () => {
  assert.equal(
    plainPreviewText("First line\nsecond line with **bold** and snake_case.\n\n- item one\n- item two"),
    "First line second line with bold and snake_case. item one item two",
  );
  assert.equal(plainPreviewText("Done.\n\n```ts\nconst x = 1;\n```"), "Done. const x = 1;");
});
