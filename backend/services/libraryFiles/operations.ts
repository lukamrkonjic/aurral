import path from "node:path";
import { isDatabaseBusy } from "../../config/db-sqlite.ts";
import { resolveDownloadRoot } from "../downloadPaths.ts";
import { logger, safeLogDiagnostic } from "../logger.ts";
import type { LibraryScanRequest } from "../libraryScanRequest.ts";
import {
  type FiledItem,
  IngestSourceError,
  applyIngestItem,
  finishIngest,
  ingestScanRequest,
  planIngest,
  resolveIngestSource,
  validateIngestOptions,
} from "./ingest.ts";
import { applyCleanupItem, createCleanupContext, finishCleanup, planCleanup } from "./cleanup.ts";
import { applyDuplicate, finishDuplicates, planDuplicates } from "./duplicates.ts";
import { applySongFix, finishSongFix, planSongFix } from "./songFix.ts";
import { noteLibraryChecked } from "./upkeepSettings.ts";
import {
  UNREADABLE_ITEM,
  countApprovedItems,
  countLibraryFileOperationItems,
  countRemovableDuplicates,
  createAutomaticOperation,
  createLibraryFileOperation,
  failUnreadableLibraryFileOperation,
  getLibraryFileOperation,
  isReviewed,
  type LibraryFileOperation,
  type LibraryFileStatus,
  listLibraryFileOperationItems,
  listMergedItems,
  listUnfinishedLibraryFileOperationIds,
  countReplaceableCopies,
  reopenForReview,
  reopenToUndo,
  type ReviewedKind,
  runApprovedItems,
  runSureItems,
  transitionLibraryFileOperation,
  updateLibraryFileOperation,
  updateLibraryFileOperationItem,
} from "./operationStore.ts";
import { libraryFileQueue } from "../jobs/queues.ts";
import { scheduleLibraryScan } from "../libraryScanWorker.ts";

type LibraryFileItem = ReturnType<typeof listLibraryFileOperationItems>[number];

const BUDGET_MS = 20000;
const BATCH = 50;

async function enqueue(operationId: number, { dedupe = true }: { dedupe?: boolean } = {}) {
  if (dedupe && libraryFileQueue.list().some((job) => job.payload?.operationId === operationId))
    return;
  libraryFileQueue.enqueue({ operationId });
}

export async function startIngest({
  sourcePath,
  mode,
  monitor = "none",
  fillTags = false,
}: {
  sourcePath?: unknown;
  mode?: unknown;
  monitor?: unknown;
  fillTags?: unknown;
} = {}) {
  validateIngestOptions({ mode, monitor });
  const source = await resolveIngestSource(sourcePath);
  const operation = createLibraryFileOperation({
    kind: "ingest",
    options: { sourcePath: source, mode, monitor, fillTags: fillTags === true },
  });
  if (operation) await enqueue(operation.id);
  return operation;
}

export async function startCleanup() {
  const operation = createLibraryFileOperation({ kind: "cleanup", options: {} });
  if (operation) await enqueue(operation.id);
  return operation;
}

export async function startSongFix(scope: "unidentified" | "all") {
  const operation = createLibraryFileOperation({ kind: "fix", options: { scope } });
  if (operation) await enqueue(operation.id);
  return operation;
}

export async function startDuplicateCheck() {
  const operation = createLibraryFileOperation({ kind: "duplicates", options: {} });
  if (operation) await enqueue(operation.id);
  return operation;
}

// Checks what is new since the last complete check, then makes the changes it
// is sure of.
export async function startAutomaticCheck(kind: ReviewedKind, since: number | null) {
  const options = kind === "fix" ? { scope: "unidentified", since } : { since };
  const operation = createAutomaticOperation(kind, options);
  if (operation) await enqueue(operation.id);
  return operation;
}

export async function applyApprovedItems(id: number) {
  if (runApprovedItems(id)) await enqueue(id);
  return getLibraryFileOperation(id);
}

export async function undoItems(id: number, positions?: number[]) {
  const undoing = reopenToUndo(id, positions);
  if (undoing) await enqueue(id);
  return undoing > 0;
}

const UNFINISHED_REASONS = {
  ingest: "The ingest stopped before Aurral got to this file. Ingest the folder again to file it.",
  cleanup: "Clean up stopped before Aurral got to this file. Run Clean up Library again.",
};

// A Move ingest keeps sources the Library has in another file, and Clean up
// keeps the extra copies of a track, until the user asks to remove them.
const removesDuplicates = (
  operation: LibraryFileStatus | undefined,
): operation is Exclude<LibraryFileOperation, { kind: ReviewedKind }> =>
  operation?.options != null &&
  (operation.kind === "cleanup" ||
    (operation.kind === "ingest" && operation.options.mode === "move"));

export async function removeDuplicateFiles(id: number) {
  const operation = getLibraryFileOperation(id);
  if (!removesDuplicates(operation)) {
    throw new IngestSourceError("Only a Move ingest removes its source files.");
  }
  if (reopenForReview(id, "remove-source", UNFINISHED_REASONS[operation.kind])) await enqueue(id);
  return getLibraryFileOperation(id);
}

export async function replaceLibraryCopies(id: number) {
  if (getLibraryFileOperation(id)?.kind !== "ingest") {
    throw new IngestSourceError("Only an ingest replaces Library copies.");
  }
  if (reopenForReview(id, "replace-library", UNFINISHED_REASONS.ingest)) await enqueue(id);
  return getLibraryFileOperation(id);
}

export function cancelLibraryFileOperation(id: number) {
  // What a check found before it was stopped can still be reviewed.
  if (
    isReviewed(getLibraryFileOperation(id)) &&
    transitionLibraryFileOperation(id, ["planning"], reviewOrComplete(id))
  ) {
    updateLibraryFileOperation(id, { summary: { stopped: "You stopped the check." } });
    return true;
  }
  return transitionLibraryFileOperation(id, ["planning", "running"], "cancelled");
}

export async function resumeLibraryFileOperations() {
  for (const id of listUnfinishedLibraryFileOperationIds()) await enqueue(id);
}

function reviewOrComplete(id: number) {
  const counts = countLibraryFileOperationItems(id);
  return counts.proposed || counts.uncertain ? "review" : "complete";
}

function plan(operation: LibraryFileOperation, deadline: number) {
  if (operation.kind === "ingest") return planIngest(operation, deadline);
  if (operation.kind === "fix") return planSongFix(operation, deadline);
  if (operation.kind === "duplicates") return planDuplicates(operation, deadline);
  return planCleanup(operation, deadline);
}

function finishWork(operation: LibraryFileOperation) {
  if (operation.kind === "ingest") return finishIngest(operation);
  if (operation.kind === "fix") return finishSongFix(operation);
  if (operation.kind === "duplicates") return finishDuplicates(operation);
  return finishCleanup(operation);
}

function statusAfterPlanning(operation: LibraryFileOperation) {
  if (isReviewed(operation)) {
    return operation.options.automatic && runSureItems(operation.id)
      ? "running"
      : reviewOrComplete(operation.id);
  }
  return countLibraryFileOperationItems(operation.id).pending ? "running" : "complete";
}

function assertFiled(item: LibraryFileItem): asserts item is FiledItem {
  if (item.targetPath === null) throw new TypeError("Ingest item has no target path");
}

async function requestScan(request: LibraryScanRequest) {
  const changedPaths = [...new Set((request.changedPaths || []).filter(Boolean))];
  if (!changedPaths.length) return;
  scheduleLibraryScan({ includeReadOnly: request.includeReadOnly === true, changedPaths });
}

async function finish(operation: LibraryFileOperation, status: string) {
  const current = getLibraryFileOperation(operation.id);
  if (!current) return failUnreadableLibraryFileOperation(operation.id);
  if (current.summary.finished) return;
  await requestScan(await finishWork(current));
  // What an automatic check was not sure of stays open.
  const open = isReviewed(operation) && reviewOrComplete(operation.id) === "review";
  updateLibraryFileOperation(operation.id, {
    status: open ? "review" : status,
    summary: { counts: countLibraryFileOperationItems(operation.id), finished: true },
  });
}

function itemApplier(operation: LibraryFileOperation) {
  if (operation.kind === "ingest") {
    return {
      context: null,
      apply: (item: LibraryFileItem) => {
        assertFiled(item);
        return applyIngestItem(operation, item);
      },
    };
  }
  if (operation.kind === "duplicates") {
    return { context: null, apply: (item: LibraryFileItem) => applyDuplicate(operation, item) };
  }
  const context = createCleanupContext();
  if (operation.kind === "fix") {
    return { context, apply: (item: LibraryFileItem) => applySongFix(operation, item, context) };
  }
  return { context, apply: (item: LibraryFileItem) => applyCleanupItem(operation, item, context) };
}

async function runSingleOperationItem(
  item: LibraryFileItem,
  apply: (
    item: LibraryFileItem,
  ) => Promise<{ status: string; reason?: string | null; details?: unknown }>,
) {
  if (!item.readable) return { status: "failed", reason: UNREADABLE_ITEM };
  try {
    return await apply(item);
  } catch (error) {
    if (isDatabaseBusy(error)) throw error;
    return { status: "failed", reason: safeLogDiagnostic(error) };
  }
}

async function applyBatch(operation: LibraryFileOperation, deadline: number) {
  const { context, apply } = itemApplier(operation);
  const processed = [];
  let cancelled = false;
  while (Date.now() < deadline && !cancelled) {
    const batch = listLibraryFileOperationItems(operation.id, {
      statuses: ["pending"],
      limit: BATCH,
      newestFirst: Boolean(operation.summary.undoing),
    });
    if (!batch.length) break;
    for (const item of batch) {
      if (getLibraryFileOperation(operation.id)?.status !== "running") {
        cancelled = true;
        break;
      }
      const result = await runSingleOperationItem(item, apply);
      updateLibraryFileOperationItem(operation.id, item.position, result);
      processed.push({ ...item, ...result });
      if (Date.now() >= deadline) break;
    }
  }
  if (operation.kind === "ingest") await requestScan(ingestScanRequest(operation, processed));
  if (context) await requestScan({ changedPaths: [...context.rescan] });
  return { cancelled };
}

function noteChecked(id: number) {
  const operation = getLibraryFileOperation(id);
  if (isReviewed(operation) && !operation.summary.stopped)
    noteLibraryChecked(operation.kind, operation.createdAt);
}

async function executeOperationSlice(operation: LibraryFileOperation, deadline: number) {
  if (operation.status === "planning") {
    if (!(await plan(operation, deadline))) return { done: false };
    const next = statusAfterPlanning(operation);
    if (transitionLibraryFileOperation(operation.id, ["planning"], next)) noteChecked(operation.id);
    return { done: next !== "running" };
  }
  if (operation.status === "cancelled") {
    await finish(operation, "cancelled");
    return { done: true };
  }
  if (operation.status !== "running") return { done: true };
  const { cancelled } = await applyBatch(operation, deadline);
  if (cancelled) {
    await finish(operation, "cancelled");
    return { done: true };
  }
  if (listLibraryFileOperationItems(operation.id, { statuses: ["pending"], limit: 1 }).length) {
    return { done: false };
  }
  await finish(operation, "complete");
  return { done: true };
}

// One bounded slice of work. Each file is checked before anything changes,
// then the changes are applied. The worker queues the next slice until the
// operation finishes or is stopped, so a restart resumes where it stopped.
export async function runLibraryFileOperation(
  id: number,
  { budgetMs = BUDGET_MS }: { budgetMs?: number } = {},
) {
  const operation = getLibraryFileOperation(id);
  if (!operation) {
    failUnreadableLibraryFileOperation(id);
    return { done: true };
  }
  const deadline = Date.now() + budgetMs;
  try {
    return await executeOperationSlice(operation, deadline);
  } catch (error) {
    if (isDatabaseBusy(error)) {
      logger.info("library-files", "The database was busy, so the operation will continue", {
        operationId: id,
      });
      return { done: false };
    }
    logger.warn("library-files", "Library file operation failed", {
      operationId: id,
      reason: safeLogDiagnostic(error),
    });
    updateLibraryFileOperation(id, { status: "failed", error: safeLogDiagnostic(error) });
    return { done: true };
  }
}

export async function processLibraryFileJob(operationId: number) {
  const { done } = await runLibraryFileOperation(operationId);
  if (!done) await enqueue(operationId, { dedupe: false });
}

const relative = (root: string, filePath: string | null | undefined) => {
  if (!filePath) return null;
  const value = path.relative(root, filePath);
  return value && !value.startsWith("..") && !path.isAbsolute(value) ? value : filePath;
};

function describeReviewProgress(operation: LibraryFileStatus, counts: Record<string, number>) {
  const { songs, groups, undoing } = operation.summary;
  const checked = songs ?? groups;
  if (operation.status !== "running") {
    return { done: checked?.next ?? 0, total: checked?.total ?? 0, unit: "files" };
  }
  const left = counts.pending || 0;
  const total = undoing || (counts.done || 0) + left;
  return { done: total - left, total, unit: "files" };
}

function describeOperationProgress(
  operation: LibraryFileStatus,
  counts: Record<string, number>,
  total: number,
  cursor: LibraryFileStatus["summary"]["cursor"],
  reviewing: number | false | null | undefined,
) {
  if (isReviewed(operation)) return describeReviewProgress(operation, counts);
  if (operation.status === "planning") {
    if (operation.kind === "cleanup") {
      return { done: cursor?.next || 0, total: cursor?.albumIds.length || 0, unit: "albums" };
    }
    return { done: total - (counts.new || 0), total, unit: "files" };
  }
  if (reviewing) {
    return { done: reviewing - (counts.pending || 0), total: reviewing, unit: "files" };
  }
  return { done: total - (counts.pending || 0), total, unit: "files" };
}

export function describeLibraryFileOperation(operation: LibraryFileStatus | undefined) {
  if (!operation) return null;
  const counts = countLibraryFileOperationItems(operation.id);
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  const {
    cursor,
    songs: _songs,
    groups: _groups,
    finished: _finished,
    ...summary
  } = operation.summary;
  const reviewing =
    operation.status === "running" && (summary.removingSources || summary.replacing);
  return {
    ...operation,
    summary,
    counts,
    progress: describeOperationProgress(operation, counts, total, cursor, reviewing),
    sources: removesDuplicates(operation) ? countRemovableDuplicates(operation.id) : null,
    replaceable: operation.kind === "ingest" ? countReplaceableCopies(operation.id) : 0,
    approved: operation.status === "review" ? countApprovedItems(operation.id) : null,
  };
}

type ItemDetails = LibraryFileItem["details"];

const describeCopies = ({ copies, keep }: ItemDetails, root: string) =>
  copies?.map(({ aside, merged: _merged, mtimeMs: _mtimeMs, ...copy }) => ({
    ...copy,
    path: relative(root, copy.path) ?? copy.path,
    keep: copy.id === keep,
    removed: aside !== undefined,
  })) ?? null;

export function describeMergedSongs(page: { offset: number; limit: number }) {
  const root = path.resolve(resolveDownloadRoot());
  return listMergedItems(page).map(({ operationId, position, mergedAt, details }) => ({
    operationId,
    position,
    mergedAt,
    copies: describeCopies(details, root) ?? [],
  }));
}

export function describeLibraryFileOperationItems(
  operation: LibraryFileStatus,
  options: Parameters<typeof listLibraryFileOperationItems>[1],
) {
  const downloadRoot = path.resolve(resolveDownloadRoot());
  const sourceRoot = (operation.kind === "ingest" && operation.options?.sourcePath) || downloadRoot;
  return listLibraryFileOperationItems(operation.id, options).map((item) => ({
    position: item.position,
    status: item.status,
    reason: item.reason,
    source: relative(sourceRoot, item.sourcePath) ?? item.sourcePath,
    target: relative(downloadRoot, item.targetPath),
    actions: item.details.actions || [item.details.action].filter(Boolean),
    tagFields: item.details.tagFields || [],
    hardlinked: item.details.hardlinked === true,
    approved: item.details.approved === true,
    changes: item.details.changes ?? null,
    copies: describeCopies(item.details, downloadRoot),
    results: item.details.results || null,
  }));
}
