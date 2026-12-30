import { Hono, type Context } from "hono";
import * as v from "valibot";
import { noCache } from "../../../middleware/cacheHeaders.ts";
import { requireAdmin, requireAuth } from "../../../middleware/guards.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import { checkIngestSource } from "../../../services/libraryFiles/ingest.ts";
import {
  applyApprovedSongFixes,
  cancelLibraryFileOperation,
  describeLibraryFileOperation,
  describeLibraryFileOperationItems,
  removeDuplicateFiles,
  startCleanup,
  startIngest,
  startSongFix,
  undoSongFixes,
} from "../../../services/libraryFiles/operations.ts";
import {
  addReadOnlyFolder,
  describeReadOnlyFolders,
  removeReadOnlyFolder,
} from "../../../services/libraryFiles/readOnlyFolders.ts";
import { listLowBitrateFiles } from "../../../services/libraryFiles/lowBitrate.ts";
import { describeSongFixer } from "../../../services/libraryFiles/songFix.ts";
import {
  approveSongFixes,
  dismissLibraryFileOperation,
  FIX_SCOPES,
  getLatestLibraryFileOperation,
  getEarlierSongFix,
  getLatestSongFix,
  getLibraryFileOperation,
  getLibraryFileOperationStatus,
  OperationConflictError,
} from "../../../services/libraryFiles/operationStore.ts";
import { asAppError } from "../../../../lib/errors.ts";

const ITEM_STATUSES = new Set([
  "new",
  "pending",
  "done",
  "duplicate",
  "conflict",
  "skipped",
  "unmatched",
  "failed",
  "proposed",
  "uncertain",
  "kept",
  "undone",
]);

function sendError<E extends AppEnv>(c: Context<E>, error: unknown) {
  if (error instanceof OperationConflictError) {
    return c.json(
      {
        error: "operation_active",
        message: error.message,
        operation: describeLibraryFileOperation(error.operation),
      },
      409,
    );
  }
  const failure = asAppError(error);
  if (failure?.code === "INGEST_SOURCE_INVALID" || failure?.code === "READ_ONLY_FOLDER_INVALID") {
    return c.json({ error: "invalid_request", message: failure.message }, 400);
  }
  return c.json(
    { error: "library_files_failed", message: failure?.message || "Library file operation failed" },
    500,
  );
}

const operationNotFound = <E extends AppEnv>(c: Context<E>) =>
  c.json({ error: "not_found", message: "Library file operation not found" }, 404);

const fixNotReady = <E extends AppEnv>(c: Context<E>) =>
  c.json({ error: "not_ready", message: "These fixes cannot be changed right now." }, 409);

const folderInput = v.object({ path: v.optional(v.nullable(v.string())) });

const sourceInput = v.object({ sourcePath: v.optional(v.string()) });

const ingestInput = v.object({
  sourcePath: v.optional(v.string()),
  mode: v.optional(v.string()),
  monitor: v.optional(v.string()),
  fillTags: v.optional(v.boolean()),
});

const fixInput = v.object({ scope: v.optional(v.picklist(FIX_SCOPES), "unidentified") });

const approvalInput = v.object({
  status: v.picklist(["proposed", "uncertain"]),
  positions: v.optional(
    v.pipe(v.array(v.pipe(v.number(), v.integer(), v.minValue(0))), v.maxLength(200)),
  ),
  approved: v.boolean(),
});

const wholeNumber = (lowest: number, highest: number) =>
  v.pipe(
    v.string(),
    v.transform(Number),
    v.number(),
    v.integer(),
    v.minValue(lowest),
    v.maxValue(highest),
  );
const lowBitrateQuery = v.object({
  minimum: v.optional(wholeNumber(1, 10_000), "320"),
  limit: v.optional(wholeNumber(1, 200), "50"),
  offset: v.optional(wholeNumber(0, 10_000_000), "0"),
});

const itemsQuery = v.object({
  status: v.optional(v.string()),
  limit: v.optional(v.string()),
  offset: v.optional(v.string()),
});

export default new Hono<AppEnv>()
  .basePath("/library")
  .get("/files", requireAuth, requireAdmin, noCache, (c) =>
    c.json({ operation: describeLibraryFileOperation(getLatestLibraryFileOperation()) }, 200),
  )
  .get("/files/read-only-folders", requireAuth, requireAdmin, noCache, async (c) => {
    try {
      return c.json(await describeReadOnlyFolders(), 200);
    } catch (error) {
      return sendError(c, error);
    }
  })
  .post(
    "/files/read-only-folders",
    requireAuth,
    requireAdmin,
    validate("json", folderInput),
    async (c) => {
      try {
        return c.json(await addReadOnlyFolder(c.req.valid("json").path), 201);
      } catch (error) {
        return sendError(c, error);
      }
    },
  )
  .delete(
    "/files/read-only-folders",
    requireAuth,
    requireAdmin,
    validate("json", folderInput),
    async (c) => {
      try {
        return c.json(await removeReadOnlyFolder(c.req.valid("json").path), 200);
      } catch (error) {
        return sendError(c, error);
      }
    },
  )
  .post(
    "/files/ingest/check",
    requireAuth,
    requireAdmin,
    validate("json", sourceInput),
    async (c) => {
      try {
        return c.json(await checkIngestSource({ sourcePath: c.req.valid("json").sourcePath }), 200);
      } catch (error) {
        return sendError(c, error);
      }
    },
  )
  .post("/files/ingest", requireAuth, requireAdmin, validate("json", ingestInput), async (c) => {
    const { sourcePath, mode, monitor, fillTags } = c.req.valid("json");
    try {
      const operation = await startIngest({
        sourcePath,
        mode,
        monitor,
        fillTags: fillTags === true,
      });
      return c.json({ operation: describeLibraryFileOperation(operation) }, 202);
    } catch (error) {
      return sendError(c, error);
    }
  })
  .post("/files/cleanup", requireAuth, requireAdmin, async (c) => {
    try {
      const operation = await startCleanup();
      return c.json({ operation: describeLibraryFileOperation(operation) }, 202);
    } catch (error) {
      return sendError(c, error);
    }
  })
  .get(
    "/files/low-bitrate",
    requireAuth,
    requireAdmin,
    noCache,
    validate("query", lowBitrateQuery),
    (c) => c.json(listLowBitrateFiles(c.req.valid("query")), 200),
  )
  .get("/files/fix", requireAuth, requireAdmin, noCache, (c) => {
    const latest = getLatestSongFix();
    return c.json(
      {
        ...describeSongFixer(),
        operation: describeLibraryFileOperation(latest),
        earlier: describeLibraryFileOperation(getEarlierSongFix(latest?.id)),
      },
      200,
    );
  })
  .post("/files/fix", requireAuth, requireAdmin, validate("json", fixInput), async (c) => {
    if (!describeSongFixer().keys.app) {
      return c.json(
        { error: "acoustid_key_missing", message: "Add an AcoustID application key first." },
        400,
      );
    }
    try {
      const operation = await startSongFix(c.req.valid("json").scope);
      return c.json({ operation: describeLibraryFileOperation(operation) }, 202);
    } catch (error) {
      return sendError(c, error);
    }
  })
  .post(
    "/files/operations/:id/approval",
    requireAuth,
    requireAdmin,
    validate("json", approvalInput),
    (c) => {
      const operation = getLibraryFileOperation(c.req.param("id"));
      if (operation?.kind !== "fix") return operationNotFound(c);
      if (operation.status !== "review") return fixNotReady(c);
      approveSongFixes(operation.id, c.req.valid("json"));
      return c.json(
        { operation: describeLibraryFileOperation(getLibraryFileOperation(operation.id)) },
        200,
      );
    },
  )
  .post("/files/operations/:id/apply", requireAuth, requireAdmin, async (c) => {
    const operation = getLibraryFileOperation(c.req.param("id"));
    if (operation?.kind !== "fix") return operationNotFound(c);
    if (operation.status !== "review") return fixNotReady(c);
    try {
      return c.json(
        { operation: describeLibraryFileOperation(await applyApprovedSongFixes(operation.id)) },
        200,
      );
    } catch (error) {
      return sendError(c, error);
    }
  })
  .post("/files/operations/:id/undo", requireAuth, requireAdmin, async (c) => {
    const operation = getLibraryFileOperation(c.req.param("id"));
    if (operation?.kind !== "fix") return operationNotFound(c);
    if (operation.status !== "failed" && !operation.summary.finished) return fixNotReady(c);
    try {
      return c.json(
        { operation: describeLibraryFileOperation(await undoSongFixes(operation.id)) },
        200,
      );
    } catch (error) {
      return sendError(c, error);
    }
  })
  .get("/files/operations/:id", requireAuth, requireAdmin, noCache, (c) => {
    const operation = getLibraryFileOperationStatus(c.req.param("id"));
    if (!operation) return operationNotFound(c);
    return c.json({ operation: describeLibraryFileOperation(operation) }, 200);
  })
  .get(
    "/files/operations/:id/items",
    requireAuth,
    requireAdmin,
    noCache,
    validate("query", itemsQuery),
    (c) => {
      const operation = getLibraryFileOperationStatus(c.req.param("id"));
      if (!operation) return operationNotFound(c);
      const query = c.req.valid("query");
      const statuses = String(query.status || "")
        .split(",")
        .map((status) => status.trim())
        .filter((status) => ITEM_STATUSES.has(status));
      const limit = Math.min(200, Math.max(1, Number.parseInt(query.limit ?? "", 10) || 50));
      const offset = Math.max(0, Number.parseInt(query.offset ?? "", 10) || 0);
      return c.json(
        {
          items: describeLibraryFileOperationItems(operation, { statuses, offset, limit }),
          offset,
          limit,
        },
        200,
      );
    },
  )
  .post("/files/operations/:id/cancel", requireAuth, requireAdmin, (c) => {
    const operation = getLibraryFileOperationStatus(c.req.param("id"));
    if (!operation) return operationNotFound(c);
    cancelLibraryFileOperation(operation.id);
    return c.json(
      { operation: describeLibraryFileOperation(getLibraryFileOperationStatus(operation.id)) },
      200,
    );
  })
  .post("/files/operations/:id/dismiss", requireAuth, requireAdmin, (c) => {
    const operation = getLibraryFileOperationStatus(c.req.param("id"));
    if (!operation) return operationNotFound(c);
    dismissLibraryFileOperation(operation.id);
    return c.json(
      { operation: describeLibraryFileOperation(getLibraryFileOperationStatus(operation.id)) },
      200,
    );
  })
  .post("/files/operations/:id/remove-sources", requireAuth, requireAdmin, async (c) => {
    const operation = getLibraryFileOperation(c.req.param("id"));
    if (!operation) return operationNotFound(c);
    try {
      return c.json(
        { operation: describeLibraryFileOperation(await removeDuplicateFiles(operation.id)) },
        200,
      );
    } catch (error) {
      return sendError(c, error);
    }
  });
