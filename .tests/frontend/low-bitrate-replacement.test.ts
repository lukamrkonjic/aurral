import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  planReplacement,
  replacementSummary,
} from "../../frontend/src/pages/Settings/utils/lowBitrateReplacement.ts";

const providers = [
  { id: "plugin:first" as const, name: "First" },
  { id: "plugin:chosen" as const, name: "Second" },
];
const list = { providers, total: 122, snapshot: "original" };

test("the confirmation and request keep the same provider, target and full list across pages", () => {
  const page = { ...list };
  const batch = planReplacement(page, 128, 320, "plugin:chosen");
  assert.ok(batch);
  page.snapshot = "changed";
  page.total = 123;
  assert.deepEqual(batch.json, {
    minimum: 128,
    targetKbps: 320,
    sourceId: "plugin:chosen",
    snapshot: "original",
  });
  assert.match(batch.title, /122/);
  assert.match(batch.body, /Second.*122 songs below 128 kbps.*all pages/);
  assert.match(batch.body, /320 kbps.*lossless/);
  assert.match(batch.body, /permanently/);
});

test("trying one song sends only its file id with the reviewed snapshot", () => {
  const trial = planReplacement(list, 192, 192, "plugin:chosen", {
    id: 76,
    title: "Test song",
    artist: "Example",
  });
  assert.ok(trial);
  assert.equal(trial.json.fileId, 76);
  assert.equal(trial.json.snapshot, list.snapshot);
  assert.match(trial.body, /Test song.*Example/);
  assert.doesNotMatch(trial.body, /122/);
});

test("a missing provider, missing snapshot, empty list or low target cannot start a batch", () => {
  assert.equal(planReplacement(list, 128, 320, "removed"), null);
  assert.equal(planReplacement({ ...list, snapshot: "" }, 128, 320, "plugin:first"), null);
  assert.equal(planReplacement({ ...list, total: 0 }, 128, 320, "plugin:first"), null);
  assert.equal(planReplacement(list, 320, 128, "plugin:first"), null);
});

test("the queue receipt distinguishes queued, previously queued and skipped songs", () => {
  assert.equal(
    replacementSummary({ total: 122, queued: 100, alreadyQueued: 12, skipped: 10 }),
    "100 of 122 queued · 12 already queued · 10 skipped",
  );
  assert.equal(
    replacementSummary({ total: 1, queued: 1, alreadyQueued: 0, skipped: 0 }),
    "1 of 1 queued",
  );
});
