import path from "node:path";
import { db, getLibraryExportRevision } from "../../config/db-sqlite.ts";
import type { LibraryAlbumsRow, LibraryMediaFilesRow, LibraryTracksRow } from "../../db/rows.ts";
import { getSourceLabel, sourcesFor, upgradeSourceIds } from "../downloadSourceService.ts";
import { isPathInsideRoot, resolveDownloadRoot } from "../downloadPaths.ts";

// Codec names as the Library scan stores them.
const LOSSLESS_CODECS = ["flac", "alac", "pcm", "monkey", "wavpack", "dsd", "true audio"];

const KBPS = "ROUND(json_extract(media.quality_json, '$.bitrate') / 1000.0)";
const CODEC = "LOWER(COALESCE(json_extract(media.quality_json, '$.format'), ''))";
const BELOW_MINIMUM = `FROM library_media_files AS media
  WHERE media.source = 'aurral' AND media.available = 1 AND ${KBPS} > 0 AND ${KBPS} < ?
    AND NOT (${LOSSLESS_CODECS.map((codec) => `${CODEC} LIKE '%${codec}%'`).join(" OR ")})`;

const countStmt = db.prepare<[number], { total: number }>(
  `SELECT COUNT(*) AS total ${BELOW_MINIMUM}`,
);

type LowBitrateRow = Pick<LibraryMediaFilesRow, "id" | "path"> & {
  kbps: number;
  title: LibraryTracksRow["title"];
  artist: LibraryTracksRow["artist_name"];
  album: LibraryAlbumsRow["title"] | null;
};
const pageStmt = db.prepare<[number, number, number], LowBitrateRow>(
  `SELECT file.id, file.path, file.kbps, track.title, track.artist_name AS artist, album.title AS album
   FROM (
     SELECT media.id, media.path, media.track_id, media.album_id, ${KBPS} AS kbps ${BELOW_MINIMUM}
     ORDER BY kbps, media.path LIMIT ? OFFSET ?
   ) AS file
   JOIN library_tracks AS track ON track.id = file.track_id
   LEFT JOIN library_albums AS album ON album.id = file.album_id
   ORDER BY file.kbps, file.path`,
);

export function lowBitrateProviders() {
  const ids = new Set(upgradeSourceIds());
  return sourcesFor({ requestKind: "track" })
    .filter(({ id }) => ids.has(id))
    .map(({ id }) => ({ id, name: getSourceLabel(id) }));
}

// Bind confirmation to the entire result set, independent of pagination and play events.
const snapshotFor = (minimum: number) => `${minimum}-${getLibraryExportRevision()}`;

type Candidate = Pick<
  LibraryMediaFilesRow,
  "id" | "track_id" | "album_id" | "path" | "size" | "mtime_ms" | "quality_json"
>;
const selectCandidates = db.prepare<[number, number | null, number | null], Candidate>(
  `SELECT media.id, media.track_id, media.album_id, media.path, media.size, media.mtime_ms, media.quality_json
   ${BELOW_MINIMUM} AND (? IS NULL OR media.id = ?) ORDER BY ${KBPS}, media.path`,
);

export const lowBitrateCandidates = db.transaction(
  (minimum: number, snapshot: string, fileId?: number) => {
    if (snapshotFor(minimum) !== snapshot) return null;
    return selectCandidates.all(minimum, fileId ?? null, fileId ?? null);
  },
);

export const listLowBitrateFiles = db.transaction(function listLowBitrateFiles({
  minimum,
  limit,
  offset,
}: {
  minimum: number;
  limit: number;
  offset: number;
}) {
  const root = path.resolve(resolveDownloadRoot());
  return {
    snapshot: snapshotFor(minimum),
    providers: lowBitrateProviders(),
    total: countStmt.get(minimum)?.total ?? 0,
    items: pageStmt.all(minimum, limit, offset).map(({ path: filePath, ...file }) => ({
      ...file,
      format: path.extname(filePath).slice(1).toUpperCase(),
      path: isPathInsideRoot(filePath, root) ? path.relative(root, filePath) : filePath,
    })),
  };
});
