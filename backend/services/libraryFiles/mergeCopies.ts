import { db } from "../../config/db-sqlite.ts";
import type { LibraryAlbumTracksRow, LibraryTracksRow } from "../../db/rows.ts";
import { albumIsOwned } from "../albumOwnership.ts";
import { downloadTracker } from "../downloadJobs/downloadTracker.ts";
import {
  copyLibraryMarks,
  getLibraryMediaFile,
  rekeyLibraryTrack,
  subsonicId,
  unlinkLibraryAlbumTrackWithoutMedia,
} from "../libraryMediaStore.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";
import { adoptLibraryFileIdentity, commitDuplicateRemoval } from "./fileIdentity.ts";
import type { MergedCopy } from "./operationStore.ts";

type MediaFile = NonNullable<ReturnType<typeof getLibraryMediaFile>>;
type SongName = {
  key: LibraryTracksRow["identity_key"];
  title: string;
  artist: string;
  album_artist: string;
};

const fileAt = (path: string) => getLibraryMediaFile({ source: "aurral", path });

const otherFileStmt = db.prepare<[number, number]>(
  "SELECT 1 FROM library_media_files WHERE track_id = ? AND id != ? AND available = 1 LIMIT 1",
);
const markedStmt = db.prepare<[string, string]>(
  `SELECT 1 FROM subsonic_stars WHERE entity_kind = 'song' AND entity_key = ?
   UNION ALL SELECT 1 FROM subsonic_ratings WHERE entity_kind = 'song' AND entity_key = ? LIMIT 1`,
);
const songNameStmt = db.prepare<[number], SongName>(
  `SELECT track.identity_key AS key, track.title,
     COALESCE(track.artist_name, artist.name, '') AS artist,
     COALESCE(artist.name, track.artist_name, '') AS album_artist
   FROM library_media_files AS media
   JOIN library_tracks AS track ON track.id = media.track_id
   LEFT JOIN library_albums AS album ON album.id = media.album_id
   LEFT JOIN library_artists AS artist ON artist.id = album.artist_id
   WHERE media.id = ?`,
);
const playsByIdStmt = db
  .prepare<[string], number>("SELECT id FROM play_events WHERE track_id = ?")
  .pluck();
const playsByNameStmt = db
  .prepare<[string, string, string], number>(
    `SELECT id FROM play_events WHERE title = ? COLLATE NOCASE
       AND (artist = ? COLLATE NOCASE OR artist = ? COLLATE NOCASE)`,
  )
  .pluck();
const sharedNameStmt = db.prepare<[string, string, string]>(
  `SELECT 1 FROM library_tracks
   WHERE title = ? COLLATE NOCASE AND artist_name = ? COLLATE NOCASE AND identity_key != ? LIMIT 1`,
);
const renamePlayStmt = db.prepare<{
  id: number;
  title: string;
  artist: string;
  from: string;
  to: string;
}>(
  `UPDATE play_events SET title = @title, artist = @artist,
     track_id = CASE track_id WHEN @from THEN @to ELSE track_id END
   WHERE id = @id`,
);
const albumLinkStmt = db.prepare<
  [number, number],
  Pick<LibraryAlbumTracksRow, "monitored"> & { asked_for: number; has_file: number }
>(
  `SELECT link.monitored, ${albumIsOwned("album")} AS asked_for,
     EXISTS (
       SELECT 1 FROM library_media_files AS media
       WHERE media.track_id = link.track_id AND media.album_id = link.album_id
     ) AS has_file
   FROM library_album_tracks AS link
   JOIN library_albums AS album ON album.id = link.album_id
   WHERE link.album_id = ? AND link.track_id = ?`,
);
const setMonitoredStmt = db.prepare<[number, number, number]>(
  "UPDATE library_album_tracks SET monitored = ? WHERE album_id = ? AND track_id = ?",
);

const sameText = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

// Plays are counted by a song's name, so they take the kept copy's. Another
// song of the same name keeps the plays they may share.
function listPlays(from: SongName, to: SongName) {
  const ids = playsByIdStmt.all(subsonicId("song", from.key));
  const sameName =
    sameText(from.title, to.title) &&
    [to.artist, to.album_artist].some((artist) => sameText(from.artist, artist));
  if (sameName || sharedNameStmt.get(from.title, from.artist, from.key)) return ids;
  const named = playsByNameStmt.all(from.title, from.artist, from.album_artist);
  return [...new Set([...ids, ...named])];
}

function renamePlays(
  ids: number[],
  name: { title: string; artist: string },
  fromKey: string,
  toKey: string,
) {
  const [from, to] = [subsonicId("song", fromKey), subsonicId("song", toKey)];
  for (const id of ids)
    renamePlayStmt.run({ id, title: name.title, artist: name.artist, from, to });
}

// An album Aurral was asked for keeps the song on its track list, no longer
// monitored so the missing-track search does not download the copy again.
function leaveAlbum(albumId: number | null, trackId: number) {
  const link = albumId ? albumLinkStmt.get(albumId, trackId) : undefined;
  if (!albumId || !link || link.has_file) return false;
  if (link.asked_for) setMonitoredStmt.run(0, albumId, trackId);
  else unlinkLibraryAlbumTrackWithoutMedia(albumId, trackId);
  return link.monitored === 1;
}

const jobsAt = (path: string) => downloadTracker.getDoneByFinalPath(path).map(({ id }) => id);
const listEntries = (extra: MediaFile, jobIds: string[]) =>
  flowPlaylistConfig.listEntriesOfLibraryFile({
    trackId: extra.track_id,
    albumId: extra.album_id,
    onlyFile: !otherFileStmt.get(extra.track_id, extra.id),
    jobIds,
  });

const nothingTakenOver = (jobs: string[]): MergedCopy => ({
  jobs,
  entries: [],
  plays: [],
  playedAs: { title: "", artist: "" },
  marked: false,
  monitored: false,
});

// The kept copy takes over the other one's favorites, ratings, plays,
// downloads, and places in playlists. `onMerged` saves what undo needs in the
// same transaction.
export const mergeLibraryCopy = db.transaction(
  (extraPath: string, keptPath: string, onMerged: (merged: MergedCopy) => void) => {
    const extra = fileAt(extraPath);
    const kept = fileAt(keptPath);
    const from = extra && songNameStmt.get(extra.id);
    const to = kept && songNameStmt.get(kept.id);
    const jobs = jobsAt(extraPath);
    if (!extra || !kept || !from || !to) {
      commitDuplicateRemoval(extraPath, keptPath);
      onMerged(nothingTakenOver(jobs));
      return;
    }
    const merged = {
      ...nothingTakenOver(jobs),
      entries: listEntries(extra, jobs),
      marked: Boolean(markedStmt.get(from.key, from.key)),
      playedAs: { title: from.title, artist: from.artist },
    };
    flowPlaylistConfig.pointEntriesAtLibraryFile(merged.entries, kept.track_id, kept.album_id);
    let track = extra.track_id;
    if (track !== kept.track_id && otherFileStmt.get(track, extra.id)) {
      copyLibraryMarks("song", from.key, to.key);
    } else if (track !== kept.track_id) {
      merged.plays = listPlays(from, to);
      renamePlays(merged.plays, to, from.key, to.key);
      rekeyLibraryTrack(track, to.key);
      track = kept.track_id;
    }
    commitDuplicateRemoval(extraPath, keptPath);
    merged.monitored = leaveAlbum(extra.album_id, track);
    onMerged(merged);
  },
);

const giveBack = db.transaction((copy: MediaFile, keptPath: string, merged: MergedCopy) => {
  flowPlaylistConfig.pointEntriesAtLibraryFile(merged.entries, copy.track_id, copy.album_id);
  const kept = fileAt(keptPath);
  const from = kept && songNameStmt.get(kept.id);
  const to = songNameStmt.get(copy.id);
  if (kept && from && to && kept.track_id !== copy.track_id) {
    renamePlays(merged.plays, merged.playedAs, from.key, to.key);
    if (merged.marked) copyLibraryMarks("song", from.key, to.key);
    if (copy.album_id) unlinkLibraryAlbumTrackWithoutMedia(copy.album_id, kept.track_id);
  }
  if (merged.monitored && copy.album_id) setMonitoredStmt.run(1, copy.album_id, copy.track_id);
});

// Brings a removed copy back into the Library with its own plays, downloads,
// and places in playlists. Favorites stay on both.
export async function splitLibraryCopy(path: string, keptPath: string, merged: MergedCopy) {
  for (const job of merged.jobs) downloadTracker.updateFinalPath(job, path);
  await adoptLibraryFileIdentity(path, { leavesOthers: true });
  const copy = fileAt(path);
  if (copy) giveBack(copy, keptPath, merged);
}
