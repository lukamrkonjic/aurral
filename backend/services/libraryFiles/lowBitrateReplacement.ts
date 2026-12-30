import { lstat } from "node:fs/promises";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { db } from "../../config/db-sqlite.ts";
import { downloadTracker } from "../downloadJobs/downloadTracker.ts";
import { resolveDownloadRoot } from "../downloadPaths.ts";
import { getLibraryForTrackIds, type LibraryTrack } from "../libraryQueryService.ts";
import {
  collectAlbumTrackTitles,
  resolveAurralOwnedTrackJobFromLibrary,
} from "../libraryTrackResearchService.ts";
import { classifyLibraryFileQuality, isAurralOwnedPath } from "../qualityProfile.ts";
import { getQualityTier } from "../qualityProfileModel.ts";
import { addUpgradesAtOnce } from "../qualityProfileService.ts";
import { passesThroughLinkedFolder } from "./fileTransfer.ts";
import { lowBitrateCandidates, lowBitrateProviders } from "./lowBitrate.ts";

type Request = {
  minimum: number;
  targetKbps: number;
  sourceId: string;
  snapshot: string;
  fileId?: number;
};

type Candidate = NonNullable<ReturnType<typeof lowBitrateCandidates>>[number];

async function inspectOriginal(file: Candidate, root: string) {
  if (!isAurralOwnedPath(file.path) || (await passesThroughLinkedFolder(root, file.path)))
    return null;
  const stat = await lstat(file.path).catch(() => null);
  if (
    !stat?.isFile() ||
    !stat.size ||
    stat.size !== file.size ||
    (file.mtime_ms !== null && Math.abs(stat.mtimeMs - file.mtime_ms) >= 1)
  )
    return null;
  return { file, original: { path: file.path, size: stat.size, mtimeMs: stat.mtimeMs } };
}

type Inspected = NonNullable<Awaited<ReturnType<typeof inspectOriginal>>>;

function stillSelected(track: LibraryTrack, file: Candidate) {
  const current = track.files.find((entry) => entry.id === file.id);
  return (
    current?.path === file.path &&
    current.size === file.size &&
    current.mtimeMs === file.mtime_ms &&
    current.albumId === file.album_id &&
    track.albums.some(
      (album) => (file.album_id === null || album.albumId === file.album_id) && album.monitored,
    )
  );
}

const queueBatch = db.transaction((batch: Inspected[], { sourceId, targetKbps }: Request) => {
  if (!batch.length || !lowBitrateProviders().some(({ id }) => id === sourceId)) return [];
  const library = getLibraryForTrackIds({
    ids: batch.map(({ file }) => file.track_id),
    source: "aurral",
    availableOnly: true,
  });
  const tracks = new Map(library.tracks.map((track) => [track.id, track]));
  const titles = new Map<number, string[]>();
  function titlesFor(id: number | null) {
    if (!id) return [];
    if (!titles.has(id)) titles.set(id, collectAlbumTrackTitles(id));
    return titles.get(id);
  }
  const plans = batch.flatMap(({ file, original }) => {
    const track = tracks.get(file.track_id);
    if (!track || !stillSelected(track, file)) return [];
    const quality = classifyLibraryFileQuality(file);
    if (!quality.bitrateKbps || getQualityTier(quality.tier)?.family === "flac") return [];
    const job = resolveAurralOwnedTrackJobFromLibrary(library, track, {
      albumTrackTitles: titlesFor(file.album_id),
      fileId: file.id,
      albumId: file.album_id,
    });
    if (!job || job.status !== "done" || job.finalPath !== file.path) return [];
    if (!job.qualityBitrateKbps) downloadTracker.updateQualityByPath(file.path, quality);
    return [{ sourceJobId: job.id, target: { sourceId, minimumKbps: targetKbps, original } }];
  });
  return addUpgradesAtOnce(plans);
});

// Freeze membership once. Paging a changing list would skip songs as the
// worker finishes upgrades. Yield between short batches so it can keep up.
export async function queueLowBitrateReplacements(input: Request) {
  const files = lowBitrateCandidates(input.minimum, input.snapshot, input.fileId);
  if (!files || (input.fileId !== undefined && !files.length)) {
    return { error: "The song list changed. Refresh it and try again." };
  }
  if (!lowBitrateProviders().some(({ id }) => id === input.sourceId)) {
    return { error: "This provider is unavailable. Refresh the list and choose another." };
  }
  const root = resolveDownloadRoot();
  const batchSize = 32;
  let queued = 0;
  let alreadyQueued = 0;
  for (let offset = 0; offset < files.length; offset += batchSize) {
    await yieldToEventLoop();
    const batch = await Promise.all(
      files.slice(offset, offset + batchSize).map((file) => inspectOriginal(file, root)),
    );
    for (const status of queueBatch.immediate(
      batch.filter((item) => item !== null),
      input,
    )) {
      if (status === "queued") queued++;
      if (status === "already-queued") alreadyQueued++;
    }
  }
  return {
    total: files.length,
    queued,
    alreadyQueued,
    skipped: files.length - queued - alreadyQueued,
  };
}
