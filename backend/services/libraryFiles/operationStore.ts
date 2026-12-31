import * as v from "valibot";
import { db, dbHelpers } from "../../config/db-sqlite.ts";
import type { LibraryFileOperationItemsRow, LibraryFileOperationsRow } from "../../db/rows.ts";

const ACTIVE_OPERATION_STATUSES = ["planning", "running"];
const FINISHED_STATUSES = new Set(["complete", "failed", "cancelled"]);
const UNREADABLE_OPERATION =
  "Aurral can't read what this operation saved, so it stopped without changing more files. Start it again.";
export const UNREADABLE_ITEM =
  "Aurral can't read what it planned for this file, so it left the file as it is. Run it again.";

const operationKindSchema = v.picklist(["ingest", "cleanup", "fix", "duplicates"]);

const ingestOptionsSchema = v.looseObject({
  sourcePath: v.string(),
  mode: v.picklist(["move", "copy", "hardlink"]),
  monitor: v.picklist(["none", "tracks", "albums"]),
  fillTags: v.optional(v.boolean(), false),
});

export const FIX_SCOPES = ["unidentified", "all"] as const;
// An automatic check looks at songs added or changed since the last one, and
// makes the changes it is sure of.
const automaticOptions = {
  automatic: v.optional(v.boolean(), false),
  since: v.optional(v.nullable(v.number()), null),
};
const fixOptionsSchema = v.looseObject({ scope: v.picklist(FIX_SCOPES), ...automaticOptions });
const duplicatesOptionsSchema = v.looseObject(automaticOptions);

const summarySchema = v.looseObject({
  listed: v.optional(v.boolean()),
  finished: v.optional(v.boolean()),
  monitor: v.optional(v.string()),
  doubles: v.optional(v.string()),
  removingSources: v.optional(v.nullable(v.number())),
  replacing: v.optional(v.nullable(v.number())),
  cursor: v.optional(v.looseObject({ next: v.number(), albumIds: v.array(v.number()) })),
  songs: v.optional(
    v.looseObject({
      next: v.number(),
      total: v.number(),
      ids: v.array(v.number()),
      failures: v.optional(v.number()),
    }),
  ),
  groups: v.optional(
    v.looseObject({ next: v.number(), total: v.number(), ids: v.array(v.array(v.number())) }),
  ),
  stopped: v.optional(v.nullable(v.string())),
  undoing: v.optional(v.nullable(v.number())),
  unchanged: v.optional(v.number()),
  dismissed: v.optional(v.boolean()),
});

const tagValueSchema = v.union([
  v.string(),
  v.number(),
  v.boolean(),
  v.array(v.string()),
  v.null(),
]);

// `aside` is where a removed copy waits, and `merged` what the kept copy took
// over from it, so that both can be undone.
const copySchema = v.object({
  id: v.number(),
  path: v.string(),
  title: v.string(),
  artist: v.string(),
  album: v.string(),
  format: v.string(),
  lossless: v.boolean(),
  kbps: v.number(),
  durationMs: v.number(),
  size: v.number(),
  mtimeMs: v.number(),
  aside: v.optional(v.string()),
  merged: v.optional(
    v.object({
      jobs: v.array(v.string()),
      entries: v.array(v.string()),
      plays: v.array(v.number()),
      playedAs: v.object({ title: v.string(), artist: v.string() }),
      marked: v.boolean(),
      monitored: v.boolean(),
    }),
  ),
});
export type SongCopy = v.InferOutput<typeof copySchema>;
export type MergedCopy = NonNullable<SongCopy["merged"]>;

const itemDetailsSchema = v.looseObject({
  title: v.optional(v.string(), ""),
  action: v.optional(v.string()),
  actions: v.optional(v.array(v.string())),
  tags: v.optional(
    v.record(v.string(), v.union([v.string(), v.number(), v.array(v.string()), v.null()])),
  ),
  tagFields: v.optional(v.array(v.string())),
  approved: v.optional(v.boolean()),
  carried: v.optional(v.boolean()),
  copies: v.optional(v.array(copySchema)),
  keep: v.optional(v.number()),
  before: v.optional(v.record(v.string(), tagValueSchema)),
  changes: v.optional(
    v.array(v.looseObject({ field: v.string(), before: v.string(), after: v.string() })),
  ),
  sameAlbum: v.optional(v.boolean()),
  albumId: v.optional(v.nullable(v.number()), null),
  sidecars: v.optional(v.array(v.string())),
  art: v.optional(v.array(v.string())),
  removable: v.optional(v.boolean()),
  replaceable: v.optional(v.boolean()),
  compared: v.optional(v.array(v.string())),
  takesName: v.optional(v.boolean()),
  hardlinked: v.optional(v.boolean()),
  results: v.optional(v.record(v.string(), v.string())),
  tagged: v.optional(v.looseObject({ size: v.number(), mtimeMs: v.number() })),
  size: v.optional(v.nullable(v.number())),
  mtimeMs: v.optional(v.nullable(v.number())),
});

export type LibraryFileOperation = NonNullable<ReturnType<typeof toOperation>>;
export type IngestOperation = Extract<LibraryFileOperation, { kind: "ingest" }>;
export type CleanupOperation = Extract<LibraryFileOperation, { kind: "cleanup" }>;
export type FixOperation = Extract<LibraryFileOperation, { kind: "fix" }>;
export type DuplicatesOperation = Extract<LibraryFileOperation, { kind: "duplicates" }>;

// The kinds that list what they would change and wait for approval.
export type ReviewedKind = "fix" | "duplicates";
export const isReviewed = <Operation extends { kind: string }>(
  operation: Operation | null | undefined,
): operation is Extract<Operation, { kind: ReviewedKind }> =>
  operation?.kind === "fix" || operation?.kind === "duplicates";

const operationFields = (row: LibraryFileOperationsRow) => ({
  id: row.id,
  status: row.status,
  error: row.error || null,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  finishedAt: row.finished_at || null,
});

const toOperation = (row: LibraryFileOperationsRow | undefined) => {
  if (!row) return undefined;
  const source = `library file operation ${row.id}`;
  const summary = dbHelpers.readJSON(summarySchema, row.summary_json || "{}", source);
  if (!summary) return undefined;
  const operation = { ...operationFields(row), summary };
  if (row.kind === "cleanup") return { ...operation, kind: "cleanup" as const, options: {} };
  if (row.kind === "fix") {
    const options = dbHelpers.readJSON(fixOptionsSchema, row.options_json, source);
    return options ? { ...operation, kind: "fix" as const, options } : undefined;
  }
  if (row.kind === "duplicates") {
    const options = dbHelpers.readJSON(duplicatesOptionsSchema, row.options_json, source);
    return options ? { ...operation, kind: "duplicates" as const, options } : undefined;
  }
  if (row.kind !== "ingest") return undefined;
  const options = dbHelpers.readJSON(ingestOptionsSchema, row.options_json, source);
  return options ? { ...operation, kind: "ingest" as const, options } : undefined;
};

const toStatus = (row: LibraryFileOperationsRow | undefined) => {
  const operation = toOperation(row);
  if (operation || !row || !v.is(operationKindSchema, row.kind)) return operation;
  return {
    ...operationFields(row),
    summary: v.parse(summarySchema, {}),
    kind: row.kind,
    options: null,
  };
};

export type LibraryFileStatus = NonNullable<ReturnType<typeof toStatus>>;

export const readItemDetails = (text: string | null) =>
  dbHelpers.readJSON(itemDetailsSchema, text ?? "{}", "library file operation item");

const toItem = (row: LibraryFileOperationItemsRow) => {
  const details = readItemDetails(row.details_json);
  return {
    position: row.position,
    sourcePath: row.source_path,
    targetPath: row.target_path || null,
    status: row.status,
    reason: row.reason || null,
    details: details ?? v.parse(itemDetailsSchema, {}),
    readable: details !== null,
  };
};

const operationRow = (id: string | number) =>
  db
    .prepare<[number], LibraryFileOperationsRow>(
      "SELECT * FROM library_file_operations WHERE id = ?",
    )
    .get(Number(id));

const activeOperationRow = () =>
  db
    .prepare<string[], LibraryFileOperationsRow>(
      `SELECT * FROM library_file_operations
     WHERE status IN (${ACTIVE_OPERATION_STATUSES.map(() => "?").join(",")})
     ORDER BY id DESC LIMIT 1`,
    )
    .get(...ACTIVE_OPERATION_STATUSES);

export function getLibraryFileOperation(id: string | number) {
  return toOperation(operationRow(id));
}

export function getLibraryFileOperationStatus(id: string | number) {
  return toStatus(operationRow(id));
}

export function getActiveLibraryFileOperation() {
  return toStatus(activeOperationRow());
}

const undismissed = (latest: LibraryFileStatus | undefined) => {
  const finished = latest && !ACTIVE_OPERATION_STATUSES.includes(latest.status);
  return finished && latest.summary.dismissed ? undefined : latest;
};

// A list of fixes or duplicates can wait for days to be reviewed, so it never
// hides the last ingest or clean up.
export function getLatestLibraryFileOperation() {
  return undismissed(
    toStatus(
      activeOperationRow() ||
        db
          .prepare<[], LibraryFileOperationsRow>(
            "SELECT * FROM library_file_operations WHERE kind IN ('ingest', 'cleanup') ORDER BY id DESC LIMIT 1",
          )
          .get(),
    ),
  );
}

// The last fixes that can still be undone after a newer check.
export function getEarlierSongFix(latestId = 0) {
  return toStatus(
    db
      .prepare<[number], LibraryFileOperationsRow>(
        `SELECT * FROM library_file_operations AS operation
         WHERE kind = 'fix' AND id < ? AND EXISTS (
           SELECT 1 FROM library_file_operation_items
           WHERE operation_id = operation.id AND status = 'done'
         )
         ORDER BY id DESC LIMIT 1`,
      )
      .get(latestId),
  );
}

export function getLatestReview(kind: ReviewedKind) {
  return undismissed(
    toStatus(
      db
        .prepare<[string], LibraryFileOperationsRow>(
          "SELECT * FROM library_file_operations WHERE kind = ? ORDER BY id DESC LIMIT 1",
        )
        .get(kind),
    ),
  );
}

export class OperationConflictError extends Error {
  declare code: string;
  declare operation: LibraryFileStatus;

  constructor(operation: LibraryFileStatus) {
    super("Another library file operation is in progress. Finish or cancel it first.");
    this.code = "LIBRARY_FILE_OPERATION_ACTIVE";
    this.operation = operation;
  }
}

export function createLibraryFileOperation({ kind, options }: { kind: string; options?: unknown }) {
  return db
    .transaction(() => {
      const active = getActiveLibraryFileOperation();
      if (active) throw new OperationConflictError(active);
      const now = Date.now();
      const result = db
        .prepare(
          `INSERT INTO library_file_operations (kind, status, options_json, summary_json, created_at, updated_at)
       VALUES (?, 'planning', ?, '{}', ?, ?)`,
        )
        .run(kind, JSON.stringify(options || {}), now, now);
      return getLibraryFileOperation(Number(result.lastInsertRowid));
    })
    .immediate();
}

export function updateLibraryFileOperation(
  id: string | number,
  {
    status,
    summary,
    error,
  }: { status?: string; summary?: Record<string, unknown>; error?: string | null } = {},
) {
  const current = getLibraryFileOperation(id);
  if (!current) return null;
  const now = Date.now();
  const nextStatus = status || current.status;
  db.prepare(
    `UPDATE library_file_operations
     SET status = ?, summary_json = ?, error = ?, updated_at = ?, finished_at = ?
     WHERE id = ?`,
  ).run(
    nextStatus,
    JSON.stringify(summary ? { ...current.summary, ...summary } : current.summary),
    error === undefined ? current.error : error,
    now,
    FINISHED_STATUSES.has(nextStatus) ? current.finishedAt || now : null,
    current.id,
  );
  return getLibraryFileOperation(id);
}

// Moves an operation on only from the status it is expected to be in.
export function transitionLibraryFileOperation(id: string | number, from: string[], to: string) {
  const now = Date.now();
  const changed = db
    .prepare(
      `UPDATE library_file_operations
     SET status = ?, updated_at = ?, finished_at = ?
     WHERE id = ? AND status IN (${from.map(() => "?").join(",")})`,
    )
    .run(to, now, FINISHED_STATUSES.has(to) ? now : null, Number(id), ...from).changes;
  return changed > 0;
}

type LibraryFileOperationItemInput = {
  position?: number;
  sourcePath: string;
  targetPath?: string | null;
  status: string;
  reason?: string | null;
  details?: unknown;
};

export function addLibraryFileOperationItems(
  id: string | number,
  items: LibraryFileOperationItemInput[],
) {
  const insert = db.prepare(
    `INSERT OR REPLACE INTO library_file_operation_items
      (operation_id, position, source_path, target_path, status, reason, details_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const next = db.prepare<[number], { position: number }>(
    "SELECT COALESCE(MAX(position), -1) + 1 AS position FROM library_file_operation_items WHERE operation_id = ?",
  );
  db.transaction(() => {
    let position = next.get(Number(id))?.position ?? 0;
    for (const item of items) {
      insert.run(
        Number(id),
        item.position ?? position++,
        item.sourcePath,
        item.targetPath || null,
        item.status,
        item.reason || null,
        item.details ? JSON.stringify(item.details) : null,
        Date.now(),
      );
    }
  })();
}

export function updateLibraryFileOperationItem(
  id: string | number,
  position: number,
  {
    status,
    targetPath,
    reason,
    details,
  }: {
    status?: string;
    targetPath?: string | null;
    reason?: string | null;
    details?: unknown;
  },
) {
  const current = db
    .prepare<[number, number], LibraryFileOperationItemsRow>(
      "SELECT * FROM library_file_operation_items WHERE operation_id = ? AND position = ?",
    )
    .get(Number(id), Number(position));
  if (!current) return;
  db.prepare(
    `UPDATE library_file_operation_items
     SET status = ?, target_path = ?, reason = ?, details_json = ?, updated_at = ?
     WHERE operation_id = ? AND position = ?`,
  ).run(
    status || current.status,
    targetPath === undefined ? current.target_path : targetPath,
    reason === undefined ? current.reason : reason,
    details === undefined ? current.details_json : JSON.stringify(details),
    Date.now(),
    Number(id),
    Number(position),
  );
}

export function listLibraryFileOperationItems(
  id: string | number,
  {
    statuses = null,
    offset = 0,
    limit = 100,
    newestFirst = false,
  }: {
    statuses?: string[] | null;
    offset?: number;
    limit?: number;
    newestFirst?: boolean;
  } = {},
) {
  const activeStatuses = Array.isArray(statuses) && statuses.length ? statuses : [];
  const filter = activeStatuses.length
    ? `AND status IN (${activeStatuses.map(() => "?").join(",")})`
    : "";
  return db
    .prepare<(string | number)[], LibraryFileOperationItemsRow>(
      `SELECT * FROM library_file_operation_items
     WHERE operation_id = ? ${filter}
     ORDER BY position ${newestFirst ? "DESC" : ""} LIMIT ? OFFSET ?`,
    )
    .all(Number(id), ...activeStatuses, Number(limit), Number(offset))
    .map(toItem);
}

export function countLibraryFileOperationItems(id: string | number) {
  const counts: Record<string, number> = {};
  for (const row of db
    .prepare<[number], { status: string; count: number }>(
      "SELECT status, COUNT(*) AS count FROM library_file_operation_items WHERE operation_id = ? GROUP BY status",
    )
    .all(Number(id)))
    counts[row.status] = row.count;
  return counts;
}

export function deleteLibraryFileOperationItems(id: string | number, statuses: string[]) {
  db.prepare(
    `DELETE FROM library_file_operation_items
     WHERE operation_id = ? AND status IN (${statuses.map(() => "?").join(",")})`,
  ).run(Number(id), ...statuses);
}

export function listUnfinishedLibraryFileOperationIds() {
  return db
    .prepare<[], number>(
      "SELECT id FROM library_file_operations WHERE status IN ('planning', 'running') ORDER BY id",
    )
    .pluck()
    .all();
}

export function failUnreadableLibraryFileOperation(id: number) {
  const now = Date.now();
  db.prepare(
    `UPDATE library_file_operations SET status = 'failed', error = ?, updated_at = ?, finished_at = ?
     WHERE id = ? AND status IN ('planning', 'running')`,
  ).run(UNREADABLE_OPERATION, now, now, id);
}

// An operation keeps a duplicate file until the user asks to remove it, and a
// worse Library copy until the user asks to replace it. The operation then
// runs again over just those files, each checked again before anything
// changes. Files a stopped operation never reached stay where they are.
const REVIEWS = {
  "remove-source": { status: "duplicate", flag: "$.removable", progress: "removingSources" },
  "replace-library": { status: "skipped", flag: "$.replaceable", progress: "replacing" },
};

export function reopenForReview(
  id: string | number,
  action: keyof typeof REVIEWS,
  unfinishedReason: string,
) {
  const { status, flag, progress } = REVIEWS[action];
  return db
    .transaction(() => {
      const operation = getLibraryFileOperation(id);
      const active = getActiveLibraryFileOperation();
      if (active) throw new OperationConflictError(active);
      if (!operation) return false;
      if (operation.status === "cancelled" && !operation.summary.finished) {
        throw Object.assign(new OperationConflictError(operation), {
          message: "It is still stopping. Try again in a moment.",
        });
      }
      const requested = db
        .prepare(
          `UPDATE library_file_operation_items
       SET status = 'pending', details_json = json_set(details_json, '$.action', ?), updated_at = ?
       WHERE operation_id = ? AND status = ? AND json_extract(details_json, ?) = 1`,
        )
        .run(action, Date.now(), operation.id, status, flag).changes;
      if (!requested) return false;
      db.prepare(
        `UPDATE library_file_operation_items SET status = 'skipped', reason = ?, updated_at = ?
       WHERE operation_id = ? AND (status = 'new'
         OR (status = 'pending' AND COALESCE(json_extract(details_json, '$.action'), '') != ?))`,
      ).run(unfinishedReason, Date.now(), operation.id, action);
      updateLibraryFileOperation(operation.id, {
        status: "running",
        summary: { finished: false, [progress]: requested },
      });
      return true;
    })
    .immediate();
}

export function restoreUnfinishedReview(id: string | number) {
  const restore = db.prepare(
    `UPDATE library_file_operation_items SET status = ?, updated_at = ?
     WHERE operation_id = ? AND status = 'pending' AND json_extract(details_json, '$.action') = ?`,
  );
  for (const [action, { status }] of Object.entries(REVIEWS)) {
    restore.run(status, Date.now(), Number(id), action);
  }
}

export function countReplaceableCopies(id: string | number) {
  return (
    db
      .prepare<[number], number>(
        `SELECT COUNT(*) FROM library_file_operation_items
     WHERE operation_id = ? AND status = 'skipped' AND json_extract(details_json, '$.replaceable') = 1`,
      )
      .pluck()
      .get(Number(id)) ?? 0
  );
}

export function countRemovableDuplicates(id: string | number) {
  return db
    .prepare<[number], { removable: number; removed: number }>(
      `SELECT
       COALESCE(SUM(json_extract(details_json, '$.removable') = 1), 0) AS removable,
       COALESCE(SUM(json_extract(details_json, '$.sourceRemoved') = 1), 0) AS removed
     FROM library_file_operation_items WHERE operation_id = ? AND status = 'duplicate'`,
    )
    .get(Number(id));
}

// Undefined positions stand for the whole group.
export function approveItems(
  id: number,
  { status, positions, approved }: { status: string; positions?: number[]; approved: boolean },
) {
  const chosen = positions ? "AND position IN (SELECT value FROM json_each(?))" : "";
  return db
    .prepare<(string | number)[]>(
      `UPDATE library_file_operation_items
       SET details_json = json_set(details_json, '$.approved', json(?)), updated_at = ?
       WHERE operation_id = ? AND status = ? ${chosen}`,
    )
    .run(
      approved ? "true" : "false",
      Date.now(),
      id,
      status,
      ...(positions ? [JSON.stringify(positions)] : []),
    ).changes;
}

export function countApprovedItems(id: number) {
  const counts: Record<string, number> = {};
  for (const row of db
    .prepare<[number], { status: string; count: number }>(
      `SELECT status, COUNT(*) AS count FROM library_file_operation_items
       WHERE operation_id = ? AND status IN ('proposed', 'uncertain')
         AND json_extract(details_json, '$.approved') = 1
       GROUP BY status`,
    )
    .all(id))
    counts[row.status] = row.count;
  return counts;
}

export function assertNothingRuns() {
  const active = getActiveLibraryFileOperation();
  if (active) throw new OperationConflictError(active);
}

// Only what the user approved is changed. The rest of the list closes.
export function runApprovedItems(id: number) {
  return db
    .transaction(() => {
      assertNothingRuns();
      const started = db
        .prepare(
          `UPDATE library_file_operation_items SET status = 'pending', updated_at = ?
           WHERE operation_id = ? AND status IN ('proposed', 'uncertain')
             AND json_extract(details_json, '$.approved') = 1`,
        )
        .run(Date.now(), id).changes;
      if (!started) return 0;
      db.prepare(
        `UPDATE library_file_operation_items SET status = 'kept', updated_at = ?
         WHERE operation_id = ? AND status IN ('proposed', 'uncertain')`,
      ).run(Date.now(), id);
      updateLibraryFileOperation(id, { status: "running", summary: { finished: false } });
      return started;
    })
    .immediate();
}

const UNDOABLE = `status = 'done' AND (
  json_type(details_json, '$.copies') IS NULL OR EXISTS (
    SELECT 1 FROM json_each(details_json, '$.copies') AS copy
    WHERE json_extract(copy.value, '$.aside') IS NOT NULL
  )
)`;

// Undefined positions stand for everything that can still be undone.
export function reopenToUndo(id: number, positions?: number[]) {
  const chosen = positions ? "AND position IN (SELECT value FROM json_each(?))" : "";
  return db
    .transaction(() => {
      assertNothingRuns();
      settleUnreachedItems(id);
      const undoing = db
        .prepare<(string | number)[]>(
          `UPDATE library_file_operation_items
           SET status = 'pending', details_json = json_set(details_json, '$.action', 'undo'), updated_at = ?
           WHERE operation_id = ? AND ${UNDOABLE} ${chosen}`,
        )
        .run(Date.now(), id, ...(positions ? [JSON.stringify(positions)] : [])).changes;
      if (!undoing) return 0;
      updateLibraryFileOperation(id, {
        status: "running",
        summary: { finished: false, undoing },
      });
      return undoing;
    })
    .immediate();
}

// A stopped run leaves songs it never reached as they were: still changed when
// it was undoing, still unchanged when it was not.
export function settleUnreachedItems(id: number) {
  db.prepare(
    `UPDATE library_file_operation_items
     SET status = CASE json_extract(details_json, '$.action') WHEN 'undo' THEN 'done' ELSE 'kept' END,
       updated_at = ?
     WHERE operation_id = ? AND status = 'pending'`,
  ).run(Date.now(), id);
}

// An automatic check goes on to make the changes it is sure of. What it took
// over from an earlier list keeps waiting for the user.
export function runSureItems(id: number) {
  return db
    .prepare(
      `UPDATE library_file_operation_items SET status = 'pending', updated_at = ?
       WHERE operation_id = ? AND status = 'proposed'
         AND json_extract(details_json, '$.approved') = 1
         AND json_extract(details_json, '$.carried') IS NULL`,
    )
    .run(Date.now(), id).changes;
}

// A new automatic check takes over what still waits for the user, so its own
// list never hides that.
export function createAutomaticOperation(kind: ReviewedKind, options: Record<string, unknown>) {
  return db
    .transaction(() => {
      const previous = getLatestReview(kind);
      const operation = createLibraryFileOperation({
        kind,
        options: { ...options, automatic: true },
      });
      if (!operation || previous?.status !== "review") return operation;
      db.prepare(
        `UPDATE library_file_operation_items
         SET operation_id = ?, details_json = json_set(details_json, '$.carried', json('true'))
         WHERE operation_id = ? AND status IN ('proposed', 'uncertain')`,
      ).run(operation.id, previous.id);
      transitionLibraryFileOperation(previous.id, ["review"], "complete");
      return operation;
    })
    .immediate();
}

export function listCarriedItems(id: number, sourcePath?: string) {
  return db
    .prepare<(string | number)[], LibraryFileOperationItemsRow>(
      `SELECT * FROM library_file_operation_items
       WHERE operation_id = ? ${sourcePath === undefined ? "" : "AND source_path = ?"}
         AND json_extract(details_json, '$.carried') = 1`,
    )
    .all(id, ...(sourcePath === undefined ? [] : [sourcePath]))
    .map(toItem);
}

type CarriedItem = ReturnType<typeof listCarriedItems>[number];

export function deleteLibraryFileOperationItem(id: number, position: number) {
  db.prepare(
    "DELETE FROM library_file_operation_items WHERE operation_id = ? AND position = ?",
  ).run(id, position);
}

// A tick or untick the user made holds when the same change is found again.
export function carriedApproval(carried: CarriedItem | undefined, approved: boolean) {
  if (!carried) return approved;
  const usual = carried.status === "proposed";
  return (carried.details.approved === true) === usual ? approved : !usual;
}

export function reviewTouchedAt(kind: ReviewedKind) {
  const latest = getLatestReview(kind);
  if (latest?.status !== "review") return null;
  const newest = db
    .prepare<[number], number | null>(
      "SELECT MAX(updated_at) FROM library_file_operation_items WHERE operation_id = ?",
    )
    .pluck()
    .get(latest.id);
  return Math.max(latest.updatedAt, newest ?? 0);
}

export function chooseKeptCopy(id: number, position: number, copyId: number) {
  const row = db
    .prepare<[number, number], LibraryFileOperationItemsRow>(
      `SELECT * FROM library_file_operation_items
       WHERE operation_id = ? AND position = ? AND status IN ('proposed', 'uncertain')`,
    )
    .get(id, position);
  const details = row && toItem(row).details;
  if (!details?.copies?.some((copy) => copy.id === copyId)) return false;
  updateLibraryFileOperationItem(id, position, { details: { ...details, keep: copyId } });
  return true;
}

// Pairs the user kept apart: put back after a merge, left out of one, or
// cleared from the page.
export function listDeclinedCopies() {
  return db
    .prepare<[], LibraryFileOperationItemsRow>(
      `SELECT item.* FROM library_file_operation_items AS item
       JOIN library_file_operations AS operation ON operation.id = item.operation_id
       WHERE operation.kind = 'duplicates' AND (
         item.status = 'undone'
         OR (item.status = 'kept' AND json_extract(item.details_json, '$.approved') IS NOT 1)
         OR (item.status IN ('proposed', 'uncertain')
           AND json_extract(operation.summary_json, '$.dismissed') = 1)
       )`,
    )
    .all()
    .map(toItem);
}

const SET_ASIDE = `FROM library_file_operation_items AS item
  JOIN library_file_operations AS operation
    ON operation.id = item.operation_id AND operation.kind = 'duplicates'
  JOIN json_each(item.details_json, '$.copies') AS copy
  WHERE item.status = 'done' AND json_extract(copy.value, '$.aside') IS NOT NULL`;

export function countRemovedCopies() {
  return (
    db
      .prepare<[], { files: number; bytes: number }>(
        `SELECT COUNT(*) AS files, COALESCE(SUM(json_extract(copy.value, '$.size')), 0) AS bytes
         ${SET_ASIDE}`,
      )
      .get() ?? { files: 0, bytes: 0 }
  );
}

export const countMergedItems = () =>
  db
    .prepare<[], number>(
      `SELECT COUNT(*) FROM (SELECT DISTINCT item.operation_id, item.position ${SET_ASIDE})`,
    )
    .pluck()
    .get() ?? 0;

export function listMergedItems({ offset, limit }: { offset: number; limit: number }) {
  return db
    .prepare<[number, number], LibraryFileOperationItemsRow>(
      `SELECT DISTINCT item.* ${SET_ASIDE}
       ORDER BY item.operation_id DESC, item.position LIMIT ? OFFSET ?`,
    )
    .all(limit, offset)
    .map((row) => ({ ...toItem(row), operationId: row.operation_id, mergedAt: row.updated_at }));
}

export function dismissLibraryFileOperation(id: string | number) {
  db.prepare(
    `UPDATE library_file_operations
     SET summary_json = json_set(summary_json, '$.dismissed', json('true')), updated_at = ?
     WHERE id = ? AND status NOT IN (${ACTIVE_OPERATION_STATUSES.map(() => "?").join(",")})`,
  ).run(Date.now(), Number(id), ...ACTIVE_OPERATION_STATUSES);
}
