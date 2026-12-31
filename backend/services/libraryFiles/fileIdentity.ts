import path from "node:path";
import { parseFile } from "../musicMetadata.ts";
import { db } from "../../config/db-sqlite.ts";
import type { LibraryAlbumsRow } from "../../db/rows.ts";
import { resolveDownloadRoot } from "../downloadPaths.ts";
import { downloadTracker } from "../downloadJobs/downloadTracker.ts";
import {
  applyMetadataEnrichment,
  buildMetadataRecord,
  scanMusicRoot,
} from "../libraryFileScanner.ts";
import { createLibraryScanExclusion, readOnlyFolderPaths } from "../libraryFolders.ts";
import {
  findLibraryAlbumByArtistTitle,
  findLibraryAlbumByReleaseMbid,
  getLibraryMediaFile,
  moveLibraryMediaFilePath,
  removeLibraryMediaFiles,
  rekeyLibraryAlbum,
  rekeyLibraryTrack,
  unlinkLibraryAlbumTrackWithoutMedia,
} from "../libraryMediaStore.ts";

function moveJobs(from: string, to: string) {
  for (const job of downloadTracker.getDoneByFinalPath(from)) {
    downloadTracker.updateFinalPath(job.id, to);
  }
}

// The Library row and every download job follow the file, so playlists and
// favorites keep finding it.
export const commitLibraryMove = db.transaction((from: string, to: string) => {
  moveLibraryMediaFilePath("aurral", from, to);
  moveJobs(from, to);
});

export const commitDuplicateRemoval = db.transaction((extra: string, kept: string) => {
  removeLibraryMediaFiles("aurral", [extra]);
  moveJobs(extra, kept);
});

function jobMetadata(filePath: string) {
  const [job] = downloadTracker.getDoneByFinalPath(filePath);
  return job
    ? {
        artistName: job.artistName,
        albumName: job.albumName,
        trackName: job.trackName,
        artistMbid: job.artistMbid,
        albumMbid: job.albumMbid,
        releaseMbid: job.releaseMbid,
        trackMbid: job.trackMbid,
        releaseYear: job.releaseYear,
        trackNumber: job.trackNumber,
        discNumber: job.discNumber,
      }
    : null;
}

type MediaFile = NonNullable<ReturnType<typeof getLibraryMediaFile>>;

function hasOtherFile(key: "album_id" | "track_id", media: MediaFile) {
  return Boolean(
    db
      .prepare<[number | null, number]>(
        `SELECT 1 FROM library_media_files WHERE ${key} = ? AND id != ? AND available = 1 LIMIT 1`,
      )
      .get(media[key], media.id),
  );
}

function findNamedAlbum(media: MediaFile, albumName: string) {
  const artistId = db
    .prepare<[number | null], Pick<LibraryAlbumsRow, "artist_id">>(
      "SELECT artist_id FROM library_albums WHERE id = ?",
    )
    .get(media.album_id)?.artist_id;
  return artistId ? findLibraryAlbumByArtistTitle(artistId, albumName) : null;
}

async function rekeyMediaFromTags(
  media: MediaFile,
  current: string,
  root: string,
  enrichment: ReturnType<typeof jobMetadata>,
  leavesOthers: boolean,
) {
  const keepsRow = (key: "album_id" | "track_id") => !leavesOthers || !hasOtherFile(key, media);
  const metadata = await parseFile(current, { skipCovers: true });
  const record = buildMetadataRecord(applyMetadataEnrichment(metadata, enrichment), current, root);
  const releaseAlbum = findLibraryAlbumByReleaseMbid(record.releaseGroupMbid);
  const namedAlbum =
    !record.releaseGroupMbid && !record.albumMbid ? findNamedAlbum(media, record.albumName) : null;
  const albumKey = (releaseAlbum || namedAlbum)?.identity_key || record.albumKey;
  if (media.album_id && albumKey && keepsRow("album_id"))
    rekeyLibraryAlbum(media.album_id, albumKey);
  if (record.trackKey && keepsRow("track_id")) rekeyLibraryTrack(media.track_id, record.trackKey);
}

function unlinkFormerAlbum(
  before: MediaFile | null | undefined,
  after: MediaFile | null | undefined,
  leavesOthers: boolean,
) {
  if (!before?.album_id || !after) return;
  if (after.album_id && before.album_id !== after.album_id) {
    unlinkLibraryAlbumTrackWithoutMedia(before.album_id, after.track_id);
  }
  if (leavesOthers && before.track_id !== after.track_id) {
    unlinkLibraryAlbumTrackWithoutMedia(before.album_id, before.track_id);
  }
}

// An upgraded file with new identity tags keeps the Library's track and
// album rows, with their favorites, play counts, and monitoring, under the
// identity the scan now reads. A file that leaves an album or track it shares
// with other files leaves those rows to them.
export async function adoptLibraryFileIdentity(
  filePath: string,
  {
    previousPath = filePath,
    leavesOthers = false,
  }: { previousPath?: string; leavesOthers?: boolean } = {},
) {
  const root = path.resolve(resolveDownloadRoot());
  const current = path.resolve(filePath);
  const previous = path.resolve(previousPath);
  if (previous !== current) moveLibraryMediaFilePath("aurral", previous, current);
  const media = getLibraryMediaFile({ source: "aurral", path: current });
  const enrichment = jobMetadata(current);
  if (media) await rekeyMediaFromTags(media, current, root, enrichment, leavesOthers);
  const before = getLibraryMediaFile({ source: "aurral", path: current });
  await scanMusicRoot({
    rootPath: root,
    source: "aurral",
    filePaths: [current],
    force: true,
    metadataEnricher: () => enrichment,
    isExcluded: createLibraryScanExclusion("aurral", {
      downloadRoot: root,
      readOnlyRoots: readOnlyFolderPaths(),
    }),
  });
  unlinkFormerAlbum(before, getLibraryMediaFile({ source: "aurral", path: current }), leavesOthers);
}
