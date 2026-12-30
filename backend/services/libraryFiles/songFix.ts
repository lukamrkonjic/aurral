import fs from "node:fs/promises";
import path from "node:path";
import { formatArtistCredit } from "../../../lib/artistCredit.ts";
import { asAppError } from "../../../lib/errors.ts";
import { db, isDatabaseBusy } from "../../config/db-sqlite.ts";
import type {
  LibraryAlbumsRow,
  LibraryArtistsRow,
  LibraryMediaFilesRow,
  LibraryTracksRow,
} from "../../db/rows.ts";
import { acoustidKeys, lookupSound, SoundLookupError } from "../apiClients/acoustid.ts";
import { fingerprintAudio } from "../audioFingerprint.ts";
import {
  AUDIO_TAG_FIELDS,
  readAudioTagsForPlanning,
  UnsupportedTagFormatError,
  writeAudioTags,
} from "../audioTags.ts";
import {
  buildLibraryTrackPath,
  findLibraryFileVariant,
  isPathInsideRoot,
  libraryAlbumFolder,
  libraryPathKey,
  resolveDownloadRoot,
} from "../downloadPaths.ts";
import { safeLogDiagnostic } from "../logger.ts";
import { playlistManager } from "../playlists/playlistManager.ts";
import {
  getAlbumByMbid,
  getRecordingReleases,
  isMetadataNotFoundError,
} from "../providers/metadataProvider.ts";
import type {
  NormalizedAlbum,
  NormalizedRelease,
  NormalizedTrack,
} from "../providers/metadataMappers.ts";
import { chooseLibraryRelease } from "../releaseResolver.ts";
import {
  applyFileChanges,
  type createCleanupContext,
  moveAlbumImages,
  renameLibraryFile,
} from "./cleanup.ts";
import { adoptLibraryFileIdentity } from "./fileIdentity.ts";
import { isSameFile, removeEmptyDirectories } from "./fileTransfer.ts";
import {
  addLibraryFileOperationItems,
  carriedApproval,
  deleteLibraryFileOperationItem,
  type FixOperation,
  getLibraryFileOperation,
  listCarriedItems,
  type listLibraryFileOperationItems,
  settleUnreachedItems,
  updateLibraryFileOperation,
  updateLibraryFileOperationItem,
} from "./operationStore.ts";
import { isNewerThan, keepOwnedFiles } from "./ownedFiles.ts";
import { readRecording } from "./recordings.ts";
import {
  albumRank,
  chooseSong,
  chooseTitle,
  isSameText,
  isUnsortedAlbum,
  orderAlbums,
  type SongChoice,
} from "./songChoice.ts";
import { musicBrainzTags, resolveCatalogGenresForAlbum } from "./tagFill.ts";

const MOST_ALBUMS_COMPARED = 4;
const OUTAGE_AFTER_FAILURES = 5;
const RUN_AGAIN = "Check your songs again.";

type SongFixItem = ReturnType<typeof listLibraryFileOperationItems>[number];
type PlannedSong = Parameters<typeof addLibraryFileOperationItems>[1][number] & {
  details: { approved: boolean; [detail: string]: unknown };
};
type CurrentTags = Awaited<ReturnType<typeof readAudioTagsForPlanning>>;
type SongRow = Pick<
  LibraryMediaFilesRow,
  "id" | "path" | "duration_ms" | "created_at" | "mtime_ms"
> & {
  recording_mbid: LibraryTracksRow["mbid"];
  album_title: LibraryAlbumsRow["title"] | null;
  release_group_mbid: LibraryAlbumsRow["release_group_mbid"];
  artist_name: LibraryArtistsRow["name"] | null;
};
type Placement = { group: NormalizedAlbum; release: NormalizedRelease; track: NormalizedTrack };
type PlanContext = {
  root: string;
  albums: Map<string, Promise<NormalizedAlbum | null>>;
  targets: Map<string, string>;
};

class MetadataOutage extends Error {}

const SONGS = `SELECT media.id, media.path, media.duration_ms, media.created_at, media.mtime_ms,
    track.mbid AS recording_mbid,
    album.title AS album_title, album.release_group_mbid, artist.name AS artist_name
  FROM library_media_files AS media
  JOIN library_tracks AS track ON track.id = media.track_id
  LEFT JOIN library_albums AS album ON album.id = media.album_id
  LEFT JOIN library_artists AS artist ON artist.id = album.artist_id
  WHERE media.source = 'aurral' AND media.available = 1`;

const isUnidentified = (song: SongRow) =>
  !song.recording_mbid ||
  song.artist_name === "Unknown Artist" ||
  (!song.release_group_mbid && isUnsortedAlbum(song.album_title ?? ""));

const ownedSongs = () =>
  keepOwnedFiles(db.prepare<[], SongRow>(`${SONGS} ORDER BY media.path`).all());

export const hasNewUnidentifiedSongs = (since: number | null) =>
  ownedSongs().some((song) => isUnidentified(song) && isNewerThan(song, since));

export function describeSongFixer() {
  const songs = ownedSongs();
  const keys = acoustidKeys();
  return {
    songs: { all: songs.length, unidentified: songs.filter(isUnidentified).length },
    keys: { app: Boolean(keys.app), user: Boolean(keys.user) },
  };
}

function loadAlbum(mbid: string, context: PlanContext) {
  const known = context.albums.get(mbid);
  if (known) return known;
  const loading = getAlbumByMbid(mbid, { withFallbackReleases: true }).catch((error: unknown) => {
    if (isMetadataNotFoundError(error)) return null;
    context.albums.delete(mbid);
    throw new MetadataOutage("MusicBrainz data is not reachable.", { cause: error });
  });
  context.albums.set(mbid, loading);
  return loading;
}

function placeOnAlbum(
  group: NormalizedAlbum,
  choice: SongChoice,
  tags: CurrentTags,
): Placement | null {
  const isSong = (track: NormalizedTrack) =>
    [track.recordingId, ...track.oldRecordingIds].some((id) =>
      choice.recordingMbids.has(id.toLowerCase()),
    );
  const tagged = tags.releaseMbid.toLowerCase();
  const releases = [
    group.releases.find((release) => tagged !== "" && release.id.toLowerCase() === tagged),
    chooseLibraryRelease(group),
    ...group.releases,
  ];
  for (const release of releases) {
    const tracks = release?.tracks.filter(isSong) ?? [];
    const [first] = tracks;
    if (!release || !first) continue;
    const track =
      tracks.find(
        (entry) =>
          entry.trackNumber === tags.trackNumber &&
          (entry.mediumNumber || 1) === (tags.discNumber || 1),
      ) ?? first;
    return { group, release, track };
  }
  return null;
}

const byItsArtist = ({ group }: Placement, choice: SongChoice) =>
  [group.artistId, ...group.artists.map(({ id }) => id)].some(
    (id) => id && choice.artistMbids.has(id.toLowerCase()),
  );

const isOfficial = ({ group }: Placement) =>
  group.releases.some(({ status }) => status?.toLowerCase() === "official");

// Among albums of one kind, a bootleg comes last.
const placementRank = (placement: Placement, choice: SongChoice) =>
  albumRank(placement.group.type, placement.group.secondaryTypes) +
  (isOfficial(placement) ? 0 : 0.5) +
  (byItsArtist(placement, choice) ? 0 : 10);

async function listAlbums(choice: SongChoice) {
  if (choice.albums.length) return choice.albums;
  for (const mbid of choice.recordingMbids) {
    const found = await getRecordingReleases(mbid).catch((error: unknown) => {
      throw new MetadataOutage("MusicBrainz is not reachable.", { cause: error });
    });
    if (!found?.placements.length) continue;
    return found.placements.map((entry) => ({
      mbid: entry.releaseGroupMbid.toLowerCase(),
      title: entry.releaseGroupTitle ?? "",
      type: "",
      secondaryTypes: [],
    }));
  }
  return [];
}

// The album the song is already on wins. Otherwise it goes on its artist's
// first release of the best kind.
async function findPlacement(
  choice: SongChoice,
  song: SongRow,
  tags: CurrentTags,
  context: PlanContext,
) {
  const albums = await listAlbums(choice);
  const { own, rest } = orderAlbums(albums, {
    releaseGroupMbid: song.release_group_mbid,
    title: song.album_title ?? "",
  });
  if (own) {
    const group = await loadAlbum(own.mbid, context);
    const placement = group && placeOnAlbum(group, choice, tags);
    if (placement) return { placement, sameAlbum: true };
  }
  const placements: Placement[] = [];
  for (const { mbid } of rest.slice(0, MOST_ALBUMS_COMPARED)) {
    const group = await loadAlbum(mbid, context);
    const placement = group && placeOnAlbum(group, choice, tags);
    if (placement) placements.push(placement);
  }
  const [placement] = placements.sort(
    (left, right) =>
      placementRank(left, choice) - placementRank(right, choice) ||
      (left.group.releaseDate ?? "9999").localeCompare(right.group.releaseDate ?? "9999"),
  );
  return placement ? { placement, sameAlbum: false } : null;
}

const keepIfSame = (current: string, found: string | undefined) =>
  found && !isSameText(current, found) ? found : current || found || "";

async function wantedTags({ group, release, track }: Placement, tags: CurrentTags) {
  const genres = tags.genres.length ? [] : await resolveCatalogGenresForAlbum(group, track);
  const found = musicBrainzTags(group, { release, track }, genres);
  const credits = track.credits ?? [];
  const artist = keepIfSame(
    tags.artist,
    credits.length ? formatArtistCredit(credits) : found.artist,
  );
  const [genre] = found.genres;
  return {
    title: chooseTitle(tags.title, found.title),
    artist,
    artists: credits.length > 1 ? credits.map(({ name }) => name) : [artist],
    albumArtist: keepIfSame(tags.albumArtist, found.albumArtist),
    album: keepIfSame(tags.album, found.album),
    year: found.year,
    trackNumber: found.trackNumber,
    discNumber: found.discNumber,
    artistMbid: credits.length
      ? credits.flatMap(({ mbid }) => (mbid ? [mbid] : []))
      : [found.artistMbid ?? ""].filter(Boolean),
    albumArtistMbid: [found.albumArtistMbid ?? ""].filter(Boolean),
    releaseGroupMbid: found.releaseGroupMbid,
    releaseMbid: found.releaseMbid,
    recordingMbid: found.recordingMbid,
    ...(!tags.genres.length && genre && { genres: [genre] }),
  };
}

type WantedTags = Awaited<ReturnType<typeof wantedTags>>;

const SHOWN_FIELDS = [
  ["Title", "title"],
  ["Artist", "artist"],
  ["Album artist", "albumArtist"],
  ["Album", "album"],
  ["Year", "year"],
  ["Track", "trackNumber"],
  ["Disc", "discNumber"],
  ["Genre", "genres"],
] as const;
const ID_FIELDS = [
  "artistMbid",
  "albumArtistMbid",
  "releaseGroupMbid",
  "releaseMbid",
  "recordingMbid",
] as const;

const shown = (value: unknown) =>
  Array.isArray(value) ? value.join(", ") : String(value || "").trim();
const sameId = (left: unknown, right: unknown) =>
  shown(left).toLowerCase() === shown(right).toLowerCase();

function listChanges(current: CurrentTags, wanted: WantedTags) {
  const changes = SHOWN_FIELDS.flatMap(([field, key]) => {
    const after = shown(wanted[key]);
    const before = shown(current[key]);
    const unwritten = key === "discNumber" && !before && after === "1";
    return after && after !== before && !unwritten ? [{ field, before, after }] : [];
  });
  const newIds = ID_FIELDS.some((key) => shown(wanted[key]) && !sameId(current[key], wanted[key]));
  return newIds
    ? [...changes, { field: "MusicBrainz IDs", before: "", after: "Updated" }]
    : changes;
}

function planTarget(song: SongRow, { group }: Placement, wanted: WantedTags, root: string) {
  return buildLibraryTrackPath(
    root,
    {
      artistName: wanted.albumArtist || wanted.artist,
      albumFolder: libraryAlbumFolder({
        albumMbid: group.id,
        artistMbid: group.artistId,
        albumName: wanted.album,
        releaseYear: group.releaseDate?.slice(0, 4) ?? null,
      }),
      albumName: wanted.album,
      trackName: wanted.title,
      trackNumber: wanted.trackNumber,
      discNumber: wanted.discNumber,
    },
    path.extname(song.path),
  );
}

async function isTaken(target: string, filePath: string, context: PlanContext) {
  const planned = context.targets.get(libraryPathKey(target));
  if (planned && planned !== filePath) return true;
  const existing = findLibraryFileVariant(target);
  return existing ? !(await isSameFile(existing, filePath).catch(() => false)) : false;
}

const snapshot = (tags: CurrentTags) =>
  Object.fromEntries(AUDIO_TAG_FIELDS.map((field) => [field, tags[field] ?? null]));

const skipped = (song: SongRow, reason: string, status = "skipped"): PlannedSong => ({
  sourcePath: song.path,
  status,
  reason,
  details: { approved: false },
});

async function readTags(filePath: string) {
  try {
    const tags = await readAudioTagsForPlanning(filePath);
    return tags.unsupportedReason ? { reason: tags.unsupportedReason } : { tags };
  } catch (error) {
    return {
      reason:
        error instanceof UnsupportedTagFormatError
          ? `${error.message}, so its tags stay as they are.`
          : "Aurral could not read this file's tags.",
    };
  }
}

async function planRename(
  song: SongRow,
  placement: Placement,
  wanted: WantedTags,
  context: PlanContext,
) {
  const target = planTarget(song, placement, wanted, context.root);
  if (target === path.resolve(song.path)) return { target: null, note: null };
  if (!isPathInsideRoot(target, context.root)) {
    return { target: null, note: "Its new name does not fit inside the Library folder." };
  }
  if (!(await isTaken(target, path.resolve(song.path), context))) return { target, note: null };
  return {
    target: null,
    note: `“${path.relative(context.root, target)}” is already taken, so this file keeps its name. If that is the same song, Clean up Library can remove the extra copy.`,
  };
}

async function recognizeSong(song: SongRow, tags: CurrentTags) {
  const durationMs = song.duration_ms ?? (await readRecording(song.path)).durationMs;
  const fingerprint = durationMs ? await fingerprintAudio(song.path) : null;
  if (!fingerprint || !durationMs) return null;
  return {
    choice: chooseSong(await lookupSound(fingerprint, durationMs), {
      title: tags.title,
      artist: tags.artist,
      recordingMbid: tags.recordingMbid,
      durationMs,
    }),
  };
}

// Without an album tag, the Library names the album after the folder, which
// says nothing against a match.
function listDoubts(choice: SongChoice, { album }: CurrentTags, sameAlbum: boolean) {
  if (sameAlbum || isUnsortedAlbum(album)) return choice.doubts;
  return [...choice.doubts, `MusicBrainz does not list this song on “${album}”.`];
}

async function planChanges(
  song: SongRow,
  tags: CurrentTags,
  choice: SongChoice,
  { placement, sameAlbum }: { placement: Placement; sameAlbum: boolean },
  context: PlanContext,
) {
  const wanted = await wantedTags(placement, tags);
  const changes = listChanges(tags, wanted);
  const { target, note } = await planRename(song, placement, wanted, context);
  if (!changes.length && !target) return null;
  const doubts = listDoubts(choice, tags, sameAlbum);
  const sure = doubts.length === 0;
  if (target) context.targets.set(libraryPathKey(target), path.resolve(song.path));
  return {
    sourcePath: song.path,
    targetPath: target,
    status: sure ? "proposed" : "uncertain",
    reason: [...doubts, note].filter(Boolean).join(" ") || null,
    details: {
      approved: sure,
      actions: [changes.length ? "tags" : "", target ? "rename" : ""].filter(Boolean),
      tags: wanted,
      before: snapshot(tags),
      changes,
      sameAlbum,
    },
  };
}

async function planSong(song: SongRow, context: PlanContext): Promise<PlannedSong | null> {
  const stat = await fs.stat(song.path).catch(() => null);
  if (!stat) return skipped(song, "The file is gone.");
  const read = await readTags(song.path);
  if (!read.tags) return skipped(song, read.reason);
  const recognized = await recognizeSong(song, read.tags);
  if (!recognized)
    return skipped(song, "Aurral could not listen to this file. It may be damaged.", "failed");
  const { choice } = recognized;
  if (!choice) return skipped(song, "AcoustID does not know this sound.", "unmatched");
  const found = await findPlacement(choice, song, read.tags, context);
  if (!found) {
    return skipped(
      song,
      `It sounds like “${choice.title}” by ${choice.artist}, but MusicBrainz lists no album for it.`,
      "unmatched",
    );
  }
  const item = await planChanges(song, read.tags, choice, found, context);
  return item && { ...item, details: { ...item.details, size: stat.size, mtimeMs: stat.mtimeMs } };
}

function plannedTargets(operationId: number) {
  return new Map(
    db
      .prepare<[number], [string, string]>(
        `SELECT target_path, source_path FROM library_file_operation_items
         WHERE operation_id = ? AND target_path IS NOT NULL`,
      )
      .raw()
      .all(operationId)
      .map(([target, source]) => [libraryPathKey(target), path.resolve(source)]),
  );
}

type SongQueue = NonNullable<FixOperation["summary"]["songs"]>;

function queueSongs(operation: FixOperation): SongQueue {
  if (operation.summary.songs) return operation.summary.songs;
  const { scope, since } = operation.options;
  const ids = ownedSongs()
    .filter((song) => (scope === "all" || isUnidentified(song)) && isNewerThan(song, since))
    .map(({ id }) => id);
  const songs = { ids, next: 0, total: ids.length };
  updateLibraryFileOperation(operation.id, { summary: { songs, unchanged: 0 } });
  return songs;
}

type CheckedSong = { item: PlannedSong | null; unchanged: boolean; outage: string | null };
const GONE: CheckedSong = { item: null, unchanged: false, outage: null };

async function checkSong(song: SongRow, context: PlanContext): Promise<CheckedSong> {
  try {
    const item = await planSong(song, context);
    return { item, unchanged: !item, outage: null };
  } catch (error) {
    if (error instanceof SoundLookupError || isDatabaseBusy(error)) throw error;
    if (error instanceof MetadataOutage) {
      const item = skipped(song, `${error.message} ${RUN_AGAIN}`);
      return { item, unchanged: false, outage: `${error.message} Try again later.` };
    }
    return {
      item: skipped(song, safeLogDiagnostic(error), "failed"),
      unchanged: false,
      outage: null,
    };
  }
}

// What an earlier list held about this song gives way to what was found now.
function saveSong(operationId: number, song: SongRow, item: PlannedSong | null) {
  const [before] = listCarriedItems(operationId, song.path);
  if (before) deleteLibraryFileOperationItem(operationId, before.position);
  if (!item) return;
  const approved = carriedApproval(before, item.details.approved);
  addLibraryFileOperationItems(operationId, [{ ...item, details: { ...item.details, approved } }]);
}

const isStillChecking = (id: number) => getLibraryFileOperation(id)?.status === "planning";

// Resolves to null when it ran out of time or was stopped.
async function checkQueue(operation: FixOperation, queue: SongQueue, deadline: number) {
  const context: PlanContext = {
    root: path.resolve(resolveDownloadRoot()),
    albums: new Map(),
    targets: plannedTargets(operation.id),
  };
  const songById = db.prepare<[number], SongRow>(`${SONGS} AND media.id = ?`);
  let unchanged = operation.summary.unchanged ?? 0;
  let failures = queue.failures ?? 0;
  for (const [index, id] of queue.ids.entries()) {
    if (index < queue.next) continue;
    if (Date.now() >= deadline || !isStillChecking(operation.id)) return null;
    const song = songById.get(id);
    const { item, outage, ...checked } = song ? await checkSong(song, context) : GONE;
    unchanged += checked.unchanged ? 1 : 0;
    failures = outage ? failures + 1 : 0;
    const summary = { songs: { ...queue, next: index + 1, failures }, unchanged };
    db.transaction(() => {
      if (song) saveSong(operation.id, song, item);
      updateLibraryFileOperation(operation.id, { summary });
    })();
    if (failures >= OUTAGE_AFTER_FAILURES) return { stopped: outage };
  }
  return { stopped: null };
}

// Checks songs one at a time and changes nothing. A lookup that every later
// song would fail as well ends the check, and what it found so far can still
// be reviewed.
export async function planSongFix(operation: FixOperation, deadline: number) {
  const queue = queueSongs(operation);
  let stopped: string | null = null;
  try {
    const checked = await checkQueue(operation, queue, deadline);
    if (!checked) return getLibraryFileOperation(operation.id)?.status !== "planning";
    stopped = checked.stopped;
  } catch (error) {
    if (!(error instanceof SoundLookupError)) throw error;
    stopped = error.message;
  }
  const songs = getLibraryFileOperation(operation.id)?.summary.songs ?? queue;
  updateLibraryFileOperation(operation.id, { summary: { songs: { ...songs, ids: [] }, stopped } });
  return true;
}

const currentPath = (item: SongFixItem) =>
  path.resolve(
    item.details.results?.rename === "done" && item.targetPath ? item.targetPath : item.sourcePath,
  );

const isEmptyTag = (value: unknown) =>
  Array.isArray(value) ? value.length === 0 : !value && value !== false;

async function restoreTags(current: string, before: NonNullable<SongFixItem["details"]["before"]>) {
  // A full date holds the year as well, and both are written to one tag.
  const { year, ...others } = before;
  await writeAudioTags(current, before.date ? others : { ...others, year }, {
    clear: AUDIO_TAG_FIELDS.filter((field) => isEmptyTag(before[field])),
  });
  const { size, mtimeMs } = await fs.stat(current);
  return { size, mtimeMs };
}

async function restoreName(current: string, original: string) {
  if (current === original) return true;
  try {
    await renameLibraryFile(current, original);
    return true;
  } catch (error) {
    if (asAppError(error)?.code !== "EEXIST") throw error;
    return false;
  }
}

// Puts back every tag the fix replaced, and the file's old name when nothing
// has taken it since.
async function undoSong(operationId: number, item: SongFixItem) {
  const { details } = item;
  const current = currentPath(item);
  const left = (reason: string) => ({ status: "skipped", reason, details });
  const stat = await fs.stat(current).catch(() => null);
  if (!stat) return left("The file is gone.");
  const expected = details.tagged ?? details;
  if (stat.size !== expected.size || stat.mtimeMs !== expected.mtimeMs)
    return left("The file changed after the fix, so Aurral left it alone.");
  if (details.results?.tags === "done" && details.before) {
    details.tagged = await restoreTags(current, details.before);
    details.results.tags = "undone";
    updateLibraryFileOperationItem(operationId, item.position, { details });
  }
  const original = path.resolve(item.sourcePath);
  const renamed = await restoreName(current, original);
  await adoptLibraryFileIdentity(renamed ? original : current, { leavesOthers: true });
  return {
    status: "undone",
    reason: renamed ? null : "Its old name is taken, so it keeps the new one.",
    details,
  };
}

export function applySongFix(
  operation: FixOperation,
  item: SongFixItem,
  context: ReturnType<typeof createCleanupContext>,
) {
  if (item.details.action === "undo") return undoSong(operation.id, item);
  return applyFileChanges(operation.id, item, context, { replaceTags: true, runAgain: RUN_AGAIN });
}

type Move = { from: string; to: string; sameAlbum: boolean };

function listMoves(operation: FixOperation): Move[] {
  const undoing = Boolean(operation.summary.undoing);
  return db
    .prepare<[number, string], { source: string; target: string; same_album: number | null }>(
      `SELECT source_path AS source, target_path AS target,
         json_extract(details_json, '$.sameAlbum') AS same_album
       FROM library_file_operation_items
       WHERE operation_id = ? AND status = ? AND target_path IS NOT NULL`,
    )
    .all(operation.id, undoing ? "undone" : "done")
    .map(({ source, target, same_album }) => ({
      from: undoing ? target : source,
      to: undoing ? source : target,
      sameAlbum: same_album === 1,
    }));
}

// Cover images follow an album that moved whole. A song that joins another
// album leaves the old cover behind and gets its new album's own.
export async function finishSongFix(operation: FixOperation) {
  settleUnreachedItems(operation.id);
  const root = path.resolve(resolveDownloadRoot());
  const moves = listMoves(operation);
  const folders = new Map<string, Move[]>();
  for (const move of moves) {
    const folder = path.dirname(move.from);
    folders.set(folder, [...(folders.get(folder) ?? []), move]);
  }
  const deepestFirst = [...folders].sort(([left], [right]) => right.length - left.length);
  for (const [folder, moved] of deepestFirst) {
    const targets = new Set(moved.map(({ to }) => path.dirname(to)));
    const [target] = targets;
    if (target && targets.size === 1 && folder !== root && moved.every((move) => move.sameAlbum))
      await moveAlbumImages(folder, target);
    await removeEmptyDirectories(folder, root);
  }
  if (moves.length) playlistManager.requestPlaylistSync();
  const joined = moves.filter((move) => !move.sameAlbum).map(({ to }) => to);
  if (joined.length) {
    const { resolveChangedAlbumCovers } = await import("../libraryArtwork.ts");
    await resolveChangedAlbumCovers(joined);
  }
  updateLibraryFileOperation(operation.id, { summary: { undoing: null } });
  return {
    includeReadOnly: false,
    changedPaths: [
      ...new Set(moves.flatMap(({ from, to }) => [path.dirname(from), path.dirname(to)])),
    ],
  };
}
