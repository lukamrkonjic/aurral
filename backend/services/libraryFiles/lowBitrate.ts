import path from "node:path";
import { db } from "../../config/db-sqlite.ts";
import type { LibraryAlbumsRow, LibraryMediaFilesRow, LibraryTracksRow } from "../../db/rows.ts";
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

export function listLowBitrateFiles({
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
    total: countStmt.get(minimum)?.total ?? 0,
    items: pageStmt.all(minimum, limit, offset).map(({ path: filePath, ...file }) => ({
      ...file,
      format: path.extname(filePath).slice(1).toUpperCase(),
      path: isPathInsideRoot(filePath, root) ? path.relative(root, filePath) : filePath,
    })),
  };
}
