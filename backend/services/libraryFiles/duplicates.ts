import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { asAppError } from "../../../lib/errors.ts";
import { db, isDatabaseBusy } from "../../config/db-sqlite.ts";
import type { LibraryAlbumsRow, LibraryMediaFilesRow, LibraryTracksRow } from "../../db/rows.ts";
import { albumIsOwned } from "../albumOwnership.ts";
import { readSoundPrint, soundGap, type SoundPrint } from "../audioFingerprint.ts";
import { readFeatures } from "../audioProfiles/profile.ts";
import { resolveDownloadRoot } from "../downloadPaths.ts";
import { safeLogDiagnostic } from "../logger.ts";
import { playlistManager } from "../playlists/playlistManager.ts";
import { moveAlbumImages } from "./cleanup.ts";
import { groupLikelyCopies } from "./duplicateGroups.ts";
import {
  ALBUM_IMAGE_EXTENSIONS,
  isSameFile,
  placeFile,
  removeEmptiedFolder,
  removeEmptyDirectories,
  removeSidecars,
  transferSidecars,
} from "./fileTransfer.ts";
import { mergeLibraryCopy, splitLibraryCopy } from "./mergeCopies.ts";
import {
  addLibraryFileOperationItems,
  assertNothingRuns,
  carriedApproval,
  countRemovedCopies,
  deleteLibraryFileOperationItem,
  type DuplicatesOperation,
  getLibraryFileOperation,
  listCarriedItems,
  listDeclinedCopies,
  type listLibraryFileOperationItems,
  listMergedItems,
  settleUnreachedItems,
  type SongCopy,
  updateLibraryFileOperation,
  updateLibraryFileOperationItem,
} from "./operationStore.ts";
import { isNewerThan, keepOwnedFiles } from "./ownedFiles.ts";
import { readRecording, SAME_LENGTH_MS } from "./recordings.ts";
import { isSameSongName, isSameSongRespelled } from "./songChoice.ts";

// Measured on a few hundred real copies: files of one recording differ in
// under a tenth of their fingerprint, whatever their file type, and different
// songs in a third or more.
const IDENTICAL_SOUND = 0.1;
const SAME_SOUND = 0.15;
const ALIKE_SOUND = 0.25;
// Shorter files, such as silent album tracks, have too little to compare.
const SHORTEST_MS = 10_000;
const SAME_KBPS = 8;
// The Library scan skips folders that start with a dot.
const REMOVED_FOLDER = ".aurral-removed";
const CHANGED = "One of the copies changed after the check. Find duplicates again.";

type DuplicateItem = ReturnType<typeof listLibraryFileOperationItems>[number];
type PlannedItem = Parameters<typeof addLibraryFileOperationItems>[1][number];
type CopyRow = Pick<
  LibraryMediaFilesRow,
  "id" | "path" | "track_id" | "album_id" | "created_at" | "mtime_ms"
> & {
  duration_ms: number;
  recording_mbid: LibraryTracksRow["mbid"];
  title: LibraryTracksRow["title"];
  artist: string;
  album: string;
  release_group_mbid: LibraryAlbumsRow["release_group_mbid"];
};
type Candidate = {
  row: CopyRow & { asked_for: number; track_number: number | null; album_files: number };
  copy: SongCopy;
  print: SoundPrint;
};

const COPIES = `FROM library_media_files AS media
  JOIN library_tracks AS track ON track.id = media.track_id
  LEFT JOIN library_albums AS album ON album.id = media.album_id
  LEFT JOIN library_artists AS artist ON artist.id = album.artist_id
  WHERE media.source = 'aurral' AND media.available = 1 AND media.duration_ms >= ${SHORTEST_MS}`;
const COLUMNS = `media.id, media.path, media.track_id, media.album_id, media.created_at,
  media.mtime_ms, media.duration_ms, track.mbid AS recording_mbid, track.title,
  COALESCE(track.artist_name, media.artist_tag, artist.name, '') AS artist,
  COALESCE(album.title, '') AS album, album.release_group_mbid`;

const allCopiesStmt = db.prepare<[], CopyRow>(`SELECT ${COLUMNS} ${COPIES}`);
const featuresStmt = db
  .prepare<[], [number, Buffer]>(
    "SELECT file_id, features FROM audio_profiles WHERE features IS NOT NULL",
  )
  .raw();
const groupStmt = db.prepare<[string], Candidate["row"]>(
  `SELECT ${COLUMNS}, ${albumIsOwned("album")} AS asked_for,
     (SELECT link.track_number FROM library_album_tracks AS link
      WHERE link.album_id = media.album_id AND link.track_id = media.track_id LIMIT 1) AS track_number,
     (SELECT COUNT(*) FROM library_media_files AS other
      WHERE other.album_id = media.album_id AND other.available = 1) AS album_files
   ${COPIES} AND media.id IN (SELECT value FROM json_each(?))`,
);
const newCopyStmt = db.prepare<[number, number, number]>(
  `SELECT 1 FROM library_media_files
   WHERE source = 'aurral' AND available = 1
     AND (created_at > ? OR (mtime_ms > ? AND mtime_ms <= ?)) LIMIT 1`,
);

export const hasNewCopies = (since: number | null, now: number) =>
  Boolean(newCopyStmt.get(since ?? 0, since ?? 0, now));

// Sound profiles are made in the background, so a song can get its own after
// the check that first saw it.
const PROFILE_DELAY_MS = 2 * 24 * 60 * 60 * 1000;

type GroupQueue = NonNullable<DuplicatesOperation["summary"]["groups"]>;

async function queueGroups(operation: DuplicatesOperation): Promise<GroupQueue> {
  if (operation.summary.groups) return operation.summary.groups;
  const { since } = operation.options;
  const freshSince = since === null ? null : since - PROFILE_DELAY_MS;
  const features = new Map(featuresStmt.all());
  const ids = await groupLikelyCopies(
    keepOwnedFiles(allCopiesStmt.all()).map((row) => ({
      id: row.id,
      trackId: row.track_id,
      recordingMbid: row.recording_mbid,
      title: row.title,
      artist: row.artist,
      durationMs: row.duration_ms,
      features: readFeatures(features.get(row.id) ?? Buffer.alloc(0)),
      fresh: isNewerThan(row, freshSince),
    })),
  );
  const groups = { ids, next: 0, total: ids.length };
  updateLibraryFileOperation(operation.id, { summary: { groups } });
  return groups;
}

const pairKey = (left: string, right: string) => JSON.stringify([left, right].sort());
const itemKey = (copies: { path: string }[]) =>
  JSON.stringify(copies.map((copy) => copy.path).sort());

type PlanContext = { automatic: boolean; declined: Map<string, string> };

function listDeclinedPairs() {
  const pairs = new Map<string, string>();
  for (const { status, details } of listDeclinedCopies()) {
    const reason =
      status === "undone" ? "You put this copy back before." : "You kept both copies before.";
    const paths = (details.copies ?? []).map((copy) => copy.path);
    for (const [index, left] of paths.entries())
      for (const right of paths.slice(index + 1)) pairs.set(pairKey(left, right), reason);
  }
  return pairs;
}

const roundedKbps = ({ kbps }: SongCopy) => Math.round(kbps / SAME_KBPS);

// Lossless first, then the highest bitrate. Copies that sound as good are
// ranked by how well the Library knows their album.
const bestFirst = (left: Candidate, right: Candidate) =>
  Number(right.copy.lossless) - Number(left.copy.lossless) ||
  roundedKbps(right.copy) - roundedKbps(left.copy) ||
  right.row.asked_for - left.row.asked_for ||
  Number(Boolean(right.row.release_group_mbid)) - Number(Boolean(left.row.release_group_mbid)) ||
  right.row.album_files - left.row.album_files ||
  left.row.created_at - right.row.created_at ||
  left.row.id - right.row.id;

const differentAlbumTracks = (left: Candidate["row"], right: Candidate["row"]) =>
  left.album_id === right.album_id &&
  Boolean(left.release_group_mbid) &&
  Boolean(left.track_number && right.track_number) &&
  left.track_number !== right.track_number;

function listDoubts(best: Candidate, other: Candidate, gap: number) {
  const { row, copy } = other;
  const sameName =
    (row.recording_mbid !== null && row.recording_mbid === best.row.recording_mbid) ||
    isSameSongName(best.copy, copy) ||
    (gap <= IDENTICAL_SOUND && isSameSongRespelled(best.copy, copy));
  const doubts = [];
  const sameSound = gap <= SAME_SOUND;
  if (!sameSound) doubts.push("They sound alike, but not the same.");
  if (!sameName)
    doubts.push(sameSound ? "They sound the same, but their names differ." : "Their names differ.");
  if (differentAlbumTracks(best.row, row)) doubts.push(`They are two tracks of “${copy.album}”.`);
  else if (row.asked_for && row.album_id !== best.row.album_id)
    doubts.push(`Without this copy, “${copy.album}” misses a song.`);
  return doubts;
}

// Null for two different songs, and otherwise why they may not be copies.
function compareCopies(best: Candidate, other: Candidate, context: PlanContext) {
  if (Math.abs(best.copy.durationMs - other.copy.durationMs) > SAME_LENGTH_MS) return null;
  const declined = context.declined.get(pairKey(best.copy.path, other.copy.path));
  if (declined && context.automatic) return null;
  const gap = soundGap(best.print, other.print);
  if (gap > ALIKE_SOUND) return null;
  return [...listDoubts(best, other, gap), ...(declined ? [declined] : [])];
}

const planItem = ([best, ...others]: [Candidate, ...Candidate[]], doubts: string[]) => ({
  sourcePath: best.copy.path,
  status: doubts.length ? "uncertain" : "proposed",
  reason: doubts.join(" ") || null,
  details: {
    title: best.copy.title,
    approved: doubts.length === 0,
    keep: best.copy.id,
    copies: [best, ...others].map(({ copy }) => copy),
  },
});

// Every sure copy joins the best one. What is left can still be a doubtful
// copy of another song in the group.
async function pairCopies(candidates: Candidate[], context: PlanContext) {
  const groups: [Candidate, ...Candidate[]][] = [];
  let rest = candidates.toSorted(bestFirst);
  for (let best = rest.shift(); best; best = rest.shift()) {
    await nextTurn();
    const group: [Candidate, ...Candidate[]] = [best];
    const others: Candidate[] = [];
    for (const other of rest) {
      const sure = compareCopies(best, other, context)?.length === 0;
      (sure ? group : others).push(other);
    }
    groups.push(group);
    rest = others;
  }
  const doubtful = groups.flatMap(([other], index) => {
    for (const [best] of groups.slice(0, index)) {
      const doubts = compareCopies(best, other, context);
      if (doubts?.length) return [planItem([best, other], doubts)];
    }
    return [];
  });
  return [
    ...groups.filter(({ length }) => length > 1).map((group) => planItem(group, [])),
    ...doubtful,
  ];
}

async function readCandidate(row: Candidate["row"]): Promise<Candidate | null> {
  const stat = await fs.stat(row.path).catch(() => null);
  if (!stat) return null;
  const { durationMs, lossless, bitrate } = await readRecording(row.path);
  const print = durationMs ? await readSoundPrint(row.path) : null;
  if (!durationMs || !print) return null;
  const { id, title, artist, album } = row;
  return {
    row,
    print,
    copy: {
      id,
      path: path.resolve(row.path),
      title,
      artist,
      album,
      format: path.extname(row.path).slice(1).toUpperCase(),
      lossless,
      kbps: Math.round(bitrate / 1000),
      durationMs,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    },
  };
}

async function checkGroup(ids: number[], context: PlanContext) {
  const candidates: Candidate[] = [];
  const unread: PlannedItem[] = [];
  for (const row of keepOwnedFiles(groupStmt.all(JSON.stringify(ids)))) {
    const candidate = await readCandidate(row);
    if (candidate) candidates.push(candidate);
    else
      unread.push({
        sourcePath: row.path,
        status: "failed",
        reason: "Aurral could not listen to this file. It may be damaged.",
      });
  }
  return { found: await pairCopies(candidates, context), unread };
}

type CheckedGroup = Awaited<ReturnType<typeof checkGroup>>;

// What an earlier list held about these files gives way to what was found now.
function saveItems(operationId: number, ids: number[], { found, unread }: CheckedGroup) {
  const checked = new Set(ids);
  const before = new Map(
    listCarriedItems(operationId)
      .filter(({ details }) => details.copies?.every(({ id }) => checked.has(id)))
      .map((item) => [itemKey(item.details.copies ?? []), item]),
  );
  for (const { position } of before.values()) deleteLibraryFileOperationItem(operationId, position);
  const items = found.map((item) => {
    const carried = before.get(itemKey(item.details.copies));
    const approved = carriedApproval(carried, item.details.approved);
    const keep = carried?.details.keep ?? item.details.keep;
    return { ...item, details: { ...item.details, approved, keep } };
  });
  addLibraryFileOperationItems(operationId, [...items, ...unread]);
}

const isStillChecking = (id: number) => getLibraryFileOperation(id)?.status === "planning";

// Listens to one group of likely copies at a time and changes nothing.
export async function planDuplicates(operation: DuplicatesOperation, deadline: number) {
  const queue = await queueGroups(operation);
  const context = { automatic: operation.options.automatic, declined: listDeclinedPairs() };
  for (const [index, ids] of queue.ids.entries()) {
    if (index < queue.next) continue;
    if (Date.now() >= deadline) return false;
    const checked = await checkGroup(ids, context);
    if (!isStillChecking(operation.id)) return true;
    db.transaction(() => {
      saveItems(operation.id, ids, checked);
      updateLibraryFileOperation(operation.id, {
        summary: { groups: { ...queue, next: index + 1 } },
      });
    })();
  }
  updateLibraryFileOperation(operation.id, {
    summary: { groups: { ids: [], next: queue.total, total: queue.total } },
  });
  return true;
}

const libraryRoot = () => path.resolve(resolveDownloadRoot());

const removedFolder = (operation: DuplicatesOperation, root: string) =>
  path.join(
    root,
    REMOVED_FOLDER,
    `${new Date(operation.createdAt).toISOString().slice(0, 10)}-${operation.id}`,
  );

const isUnchanged = async (filePath: string, copy: SongCopy) => {
  const stat = await fs.stat(filePath).catch(() => null);
  return stat?.size === copy.size && Math.abs(stat.mtimeMs - copy.mtimeMs) < 1;
};

// A stopped move can leave the file under both names.
async function moveFile(from: string, to: string) {
  try {
    await placeFile(from, to, "move");
  } catch (error) {
    const bothNames =
      asAppError(error)?.code === "EEXIST" && (await isSameFile(from, to).catch(() => false));
    if (!bothNames) throw error;
    await fs.unlink(from);
  }
  await transferSidecars(from, to, "move").catch(() => []);
}

type Save = () => void;

const exists = (filePath: string) =>
  fs.stat(filePath).then(
    () => true,
    () => false,
  );

async function moveBack(aside: string, original: string) {
  if (!(await exists(aside))) return;
  if (!(await exists(original))) await moveFile(aside, original);
  else if (await isSameFile(aside, original)) await fs.unlink(aside);
}

// A file already set aside was moved by a run that stopped before the Library
// followed.
async function setAside(copy: SongCopy, kept: SongCopy, aside: string, save: Save) {
  if (!(await isUnchanged(copy.path, copy)))
    return Boolean(copy.aside) && !(await exists(copy.path)) && (await exists(aside));
  if (!keepOwnedFiles([copy]).length) return false;
  copy.aside = aside;
  save();
  await transferSidecars(copy.path, kept.path, "copy").catch(() => []);
  await moveFile(copy.path, aside);
  return true;
}

// Undefined once the copy is gone from the Library, and otherwise why it stays.
async function removeCopy(copy: SongCopy, kept: SongCopy, folder: string, save: Save) {
  const aside = copy.aside ?? path.join(folder, path.relative(libraryRoot(), copy.path));
  try {
    if (!(await setAside(copy, kept, aside, save))) return CHANGED;
    mergeLibraryCopy.immediate(copy.path, kept.path, (merged) => {
      copy.merged = merged;
      save();
    });
    return undefined;
  } catch (error) {
    if (!isDatabaseBusy(error)) {
      delete copy.merged;
      await moveBack(aside, copy.path);
    }
    throw error;
  }
}

// A copy's failure leaves the ones before it merged, and undo can still
// bring those back.
async function eachCopy(
  copies: SongCopy[],
  change: (copy: SongCopy) => Promise<string | undefined>,
) {
  const reasons = new Set<string>();
  for (const copy of copies) {
    try {
      const reason = await change(copy);
      if (reason) reasons.add(reason);
    } catch (error) {
      if (isDatabaseBusy(error)) throw error;
      reasons.add(safeLogDiagnostic(error));
    }
  }
  return [...reasons].join(" ") || null;
}

async function mergeSong(operation: DuplicatesOperation, item: DuplicateItem) {
  const { details } = item;
  const copies = details.copies ?? [];
  const kept = copies.find(({ id }) => id === details.keep);
  if (!kept || !(await isUnchanged(kept.path, kept)))
    return { status: "skipped", reason: CHANGED, details };
  const folder = removedFolder(operation, libraryRoot());
  const save = () => updateLibraryFileOperationItem(operation.id, item.position, { details });
  const extras = copies.filter((copy) => copy !== kept && !copy.merged);
  const reason = await eachCopy(extras, (copy) => removeCopy(copy, kept, folder, save));
  for (const copy of extras) if (!copy.merged) delete copy.aside;
  const merged = copies.some((copy) => copy.merged);
  return { status: merged ? "done" : "skipped", reason, details };
}

async function restoreCopy(copy: SongCopy, kept: SongCopy, save: Save) {
  const { aside, merged } = copy;
  if (!aside || !merged) return undefined;
  await moveBack(aside, copy.path);
  if (await exists(aside)) return "Another file has its old name now, so it was not put back.";
  if (!(await exists(copy.path))) return "The removed copy is gone, so it can't be put back.";
  await splitLibraryCopy(copy.path, kept.path, merged);
  delete copy.aside;
  delete copy.merged;
  save();
  return undefined;
}

async function undoMerge(operation: DuplicatesOperation, item: DuplicateItem) {
  const { details } = item;
  const copies = details.copies ?? [];
  const kept = copies.find(({ id }) => id === details.keep);
  if (!kept) return { status: "done", reason: CHANGED, details };
  const save = () => updateLibraryFileOperationItem(operation.id, item.position, { details });
  const removed = copies.filter(({ aside }) => aside).reverse();
  const reason = await eachCopy(removed, (copy) => restoreCopy(copy, kept, save));
  const left = copies.some(({ aside }) => aside);
  if (left) delete details.action;
  return { status: left ? "done" : "undone", reason, details };
}

export const applyDuplicate = (operation: DuplicatesOperation, item: DuplicateItem) =>
  item.details.action === "undo" ? undoMerge(operation, item) : mergeSong(operation, item);

const changedCopiesStmt = db
  .prepare<[number], string>(
    `SELECT json_extract(copy.value, '$.path')
     FROM library_file_operation_items AS item, json_each(item.details_json, '$.copies') AS copy
     WHERE item.operation_id = ? AND (
       item.status = 'undone' OR json_extract(copy.value, '$.merged') IS NOT NULL
     )`,
  )
  .pluck();

function foldersUpTo(root: string, folder: string) {
  const folders = [];
  for (let next = folder; next.startsWith(`${root}${path.sep}`); next = path.dirname(next))
    folders.push(next);
  return folders;
}

async function holdsOnlyCovers(folder: string) {
  const entries = await fs.readdir(folder, { withFileTypes: true }).catch(() => []);
  return (
    entries.length > 0 &&
    entries.every(
      (entry) =>
        entry.isFile() && ALBUM_IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase()),
    )
  );
}

// Cover images leave with the last song of a folder, and come back with it.
export async function finishDuplicates(operation: DuplicatesOperation) {
  settleUnreachedItems(operation.id);
  const root = libraryRoot();
  const removed = removedFolder(operation, root);
  const changed = new Set(changedCopiesStmt.all(operation.id).map((file) => path.dirname(file)));
  const folders = new Set([...changed].flatMap((folder) => foldersUpTo(root, folder)));
  const deepestFirst = [...folders].sort((left, right) => right.length - left.length);
  for (const folder of deepestFirst) {
    const aside = path.join(removed, path.relative(root, folder));
    if (await holdsOnlyCovers(folder)) await moveAlbumImages(folder, aside);
    else if (await exists(folder)) await moveAlbumImages(aside, folder);
    await removeEmptyDirectories(folder, root);
    await removeEmptyDirectories(aside, root);
  }
  if (changed.size) playlistManager.requestPlaylistSync();
  updateLibraryFileOperation(operation.id, { summary: { undoing: null } });
  return { includeReadOnly: false, changedPaths: [...changed] };
}

const PURGE_BATCH = 200;

// Frees the space the removed copies take. After this they can't be put back.
export async function deleteRemovedCopies() {
  assertNothingRuns();
  const root = libraryRoot();
  for (;;) {
    const items = listMergedItems({ offset: 0, limit: PURGE_BATCH });
    if (!items.length) return countRemovedCopies();
    for (const { operationId, position, details } of items) {
      for (const copy of details.copies ?? []) {
        if (!copy.aside) continue;
        await fs.rm(copy.aside, { force: true });
        await removeSidecars(copy.aside);
        for (const folder of foldersUpTo(root, path.dirname(copy.aside)))
          await removeEmptiedFolder(folder, root);
        delete copy.aside;
      }
      updateLibraryFileOperationItem(operationId, position, { details });
    }
  }
}
