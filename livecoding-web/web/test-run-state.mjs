import assert from "node:assert/strict";

import {
  classifyPreviewState,
  findOldestPendingOperation,
  selectRecoverySource,
} from "./src/run-state.js";

const base = {
  previewUnavailable: false,
  desiredPending: false,
  workerPresent: true,
  workerReady: true,
  editorSrc: "A",
  runningSrc: "A",
  pendingOperations: 0,
};

assert.equal(classifyPreviewState(base), "current");
assert.equal(
  classifyPreviewState({ ...base, pendingOperations: 2 }),
  "pending",
  "queued B -> A work must not turn green merely because A is still running",
);
assert.equal(
  classifyPreviewState({ ...base, pendingOperations: 1 }),
  "pending",
  "an in-flight reset must remain visibly busy",
);
assert.equal(
  classifyPreviewState({ ...base, editorSrc: "", pendingOperations: 1 }),
  "stale",
  "a blank editor is a persistent mismatch, not a transient update",
);
assert.equal(
  classifyPreviewState({ ...base, previewUnavailable: true }),
  "stale",
  "compiled placeholders never claim a current preview",
);
assert.equal(
  classifyPreviewState({ ...base, workerReady: false }),
  "pending",
  "worker boot remains a compact pending state",
);
assert.equal(
  classifyPreviewState({ ...base, workerPresent: false, workerReady: false }),
  "stale",
  "a failed/stopped worker is an explicit persistent state",
);

assert.deepEqual(
  findOldestPendingOperation(new Map([[4, "B"]]), new Set([3]), "A"),
  { type: "reset", id: 3, src: "A" },
);
assert.deepEqual(
  findOldestPendingOperation(new Map([[2, "B"], [5, "C"]]), new Set([3]), "A"),
  { type: "swap", id: 2, src: "B" },
);

assert.equal(
  selectRecoverySource({
    stableFallback: "P",
    failedFallback: true,
    sourceFailed: true,
    failedSrc: "F",
    desiredSrc: "D",
    rejectedSrc: "D",
  }),
  "P",
  "a failed recovery fallback advances to older stable code",
);
assert.equal(
  selectRecoverySource({
    stableFallback: null,
    failedFallback: true,
    sourceFailed: true,
    failedSrc: "F",
    desiredSrc: "D",
    rejectedSrc: "D",
  }),
  null,
  "a failed fallback must not bounce back to known-crashing desired code",
);
assert.equal(
  selectRecoverySource({
    stableFallback: null,
    failedFallback: true,
    sourceFailed: true,
    failedSrc: "F",
    desiredSrc: "C",
    rejectedSrc: "D",
  }),
  "C",
  "a newer edit queued during recovery survives a failed fallback",
);
assert.equal(
  selectRecoverySource({
    stableFallback: null,
    failedFallback: false,
    sourceFailed: true,
    failedSrc: "D",
    desiredSrc: "D",
    rejectedSrc: "D",
  }),
  "D",
  "without a stable fallback, a newly crashed source gets a bounded clean-worker retry",
);

console.log("PASS: preview and recovery lifecycle state");
