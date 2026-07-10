// Pure preview/recovery state helpers. Keeping these independent of the DOM and
// Worker makes the lifecycle invariants cheap to exercise in Node.

export function classifyPreviewState({
  previewUnavailable,
  desiredPending,
  workerPresent,
  workerReady,
  editorSrc,
  runningSrc,
  pendingOperations,
}) {
  const hasEditorSource = editorSrc !== null;
  const operationsPending = pendingOperations > 0;
  const current = Boolean(
    !previewUnavailable &&
    !desiredPending &&
    !operationsPending &&
    workerReady &&
    editorSrc?.trim() &&
    runningSrc === editorSrc
  );
  if (current) return "current";

  const pending = Boolean(
    !previewUnavailable &&
    workerPresent &&
    (!hasEditorSource ||
      (editorSrc?.trim() && (desiredPending || operationsPending || !workerReady)))
  );
  return pending ? "pending" : "stale";
}

export function findOldestPendingOperation(swapSrcById, resetIds, runningSrc) {
  const swap = swapSrcById.entries().next();
  const reset = resetIds.values().next();
  const swapId = swap.done ? Infinity : swap.value[0];
  const resetId = reset.done ? Infinity : reset.value;
  if (swapId === Infinity && resetId === Infinity) return null;
  return swapId < resetId
    ? { type: "swap", id: swapId, src: swap.value[1] }
    : { type: "reset", id: resetId, src: runningSrc };
}

export function selectRecoverySource({
  stableFallback,
  failedFallback,
  sourceFailed,
  failedSrc,
  desiredSrc,
  rejectedSrc,
}) {
  if (stableFallback) return stableFallback;
  if (failedFallback) {
    return desiredSrc?.trim() && desiredSrc !== failedSrc && desiredSrc !== rejectedSrc
      ? desiredSrc
      : null;
  }
  if (sourceFailed) return failedSrc;
  return desiredSrc?.trim() && desiredSrc !== failedSrc ? desiredSrc : null;
}
