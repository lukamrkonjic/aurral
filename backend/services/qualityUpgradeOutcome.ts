import fs from "fs/promises";
import { randomUUID } from "node:crypto";
import { db } from "../config/db-sqlite.ts";
import { resolveDownloadRoot } from "./downloadFolderConfig.ts";
import path from "path";
import { logger, safeLogDiagnostic } from "./logger.ts";
import {
  downloadTracker,
  linksLibraryFileIntoFlow,
  type DownloadJob,
} from "./downloadJobs/downloadTracker.ts";
import {
  isAurralOwnedPath,
  meetsUpgradeTarget,
  validateParsedQuality,
  type QualityJob,
} from "./qualityProfile.ts";
import { parseFile } from "./musicMetadata.ts";
import type { classifyAudioQuality } from "./qualityProfileModel.ts";
import { flowPlaylistConfig } from "./playlists/flowPlaylistConfig.ts";
import { recordTrackJobActivity } from "./aurralHistoryService.ts";
import { adoptLibraryFileIdentity } from "./libraryFiles/fileIdentity.ts";
import { playlistManager } from "./playlists/playlistManager.ts";
import { scheduleLibraryScan } from "./libraryScanWorker.ts";
import {
  passesThroughLinkedFolder,
  removeSidecars,
  transferSidecars,
} from "./libraryFiles/fileTransfer.ts";

type AudioQuality = ReturnType<typeof classifyAudioQuality>;

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// An upgrade with the old file's name lands beside it as "07 - Title (2)".
// Once the old file is gone, the upgrade takes its name back. A hardlinked
// old file only loses this link, so its other copy is never touched.
async function takeReplacedFileName(oldPath: string, newPath: string) {
  const directory = path.dirname(oldPath);
  const base = path.basename(oldPath, path.extname(oldPath));
  const extension = path.extname(newPath);
  if (path.dirname(newPath) !== directory) return newPath;
  if (
    !new RegExp(`^${escapeRegExp(base)} \\(\\d+\\)${escapeRegExp(extension)}$`).test(
      path.basename(newPath),
    )
  ) {
    return newPath;
  }
  const target = path.join(directory, `${base}${extension}`);
  try {
    await fs.link(newPath, target);
    await fs.unlink(newPath);
    return target;
  } catch {
    return newPath;
  }
}

// The replaced file's lyrics are the upgrade's lyrics. Under the same name
// they already sit beside it; otherwise they move to it.
async function keepReplacedSidecars(oldPath: string, newPath: string) {
  const base = (filePath: string) => filePath.slice(0, -path.extname(filePath).length);
  if (base(oldPath) === base(newPath)) return;
  try {
    await transferSidecars(oldPath, newPath, "move");
  } catch {
    return;
  }
  await removeSidecars(oldPath).catch(() => {});
}

// An upgrade whose original is gone, or one queued from a flow's link to a
// Library file, replaces nothing: only the Library replaces its files. The
// link's upgrade keeps a new file that is that Library file or that a client
// filed in a read-only folder.
async function discardUpgrade(
  upgradeJob: QualityJob,
  finalPath: string,
  original: DownloadJob | null | undefined,
) {
  const kept =
    !isAurralOwnedPath(finalPath) ||
    (original?.finalPath && path.resolve(finalPath) === path.resolve(original.finalPath)) ||
    upgradeJob.upgradeTarget?.original.path === path.resolve(finalPath) ||
    (await passesThroughLinkedFolder(resolveDownloadRoot(), finalPath));
  if (!kept) await fs.rm(finalPath, { force: true }).catch(() => {});
  if (upgradeJob.upgradeTarget) {
    await finalizeQualityUpgradeFailure(
      upgradeJob,
      "The original changed or the new file did not meet the selected source and bitrate",
    );
  } else downloadTracker.removeJob(upgradeJob.id);
  return null;
}

const replaceablePath = (original: DownloadJob | null | undefined) =>
  original?.finalPath && !linksLibraryFileIntoFlow(original) ? original.finalPath : null;

async function ownedRegularFile(filePath: string) {
  return (
    isAurralOwnedPath(filePath) &&
    !(await passesThroughLinkedFolder(resolveDownloadRoot(), filePath)) &&
    (await fs.lstat(filePath).catch(() => null))?.isFile()
  );
}

async function unchangedOriginal(job: QualityJob, original: DownloadJob, oldPath: string) {
  const snapshot = job.upgradeTarget?.original;
  if (!snapshot || (await passesThroughLinkedFolder(resolveDownloadRoot(), oldPath))) return false;
  const stat = await fs.lstat(oldPath).catch(() => null);
  return (
    stat?.isFile() &&
    stat.size === snapshot.size &&
    stat.mtimeMs === snapshot.mtimeMs &&
    downloadTracker.findActiveUpgradeJob(original)?.id === job.id
  );
}

// A queued batch may wait for hours. Verify the committed candidate after
// tagging and the exact file that the user approved before removing anything.
async function confirmTargetedUpgrade(
  job: QualityJob,
  original: DownloadJob,
  oldPath: string,
  newPath: string,
  quality: AudioQuality | null | undefined,
) {
  const target = job.upgradeTarget;
  if (
    !target ||
    target.sourceId !== job.downloadSource ||
    (quality && !meetsUpgradeTarget(original, target, quality)) ||
    !isAurralOwnedPath(oldPath) ||
    oldPath === newPath ||
    !(await ownedRegularFile(newPath))
  )
    return null;
  const parsed = await parseFile(newPath, { duration: true, skipCovers: true }).catch(() => null);
  const measured = validateParsedQuality(parsed, newPath, { upgradeForJobId: original.id });
  if (!measured.valid || !meetsUpgradeTarget(original, target, measured.quality)) return null;
  return (await unchangedOriginal(job, original, oldPath)) ? measured.quality : null;
}

// The step runs again after an error, so a new file left here would become
// another copy in the Library every time. It only goes once the original is back.
async function undoReplacement(oldPath: string, backup: string, newPath: string) {
  await fs.rename(backup, oldPath).catch((error: NodeJS.ErrnoException) => {
    // Without a backup, the original never moved.
    if (error.code !== "ENOENT") throw error;
  });
  if (newPath === oldPath || !(await fs.lstat(oldPath).catch(() => null))) return;
  await fs.rm(newPath, { force: true }).catch(() => {});
}

// Keep the approved original beside its replacement until all download
// references have committed. A failed transaction restores the old file.
async function replaceUpgradeFile(
  job: QualityJob,
  oldPath: string,
  finalPath: string,
  quality: AudioQuality | null | undefined,
) {
  const replaced = oldPath !== finalPath && isAurralOwnedPath(oldPath);
  const backup =
    replaced && job.upgradeTarget
      ? path.join(path.dirname(oldPath), `.aurral-upgrade-${randomUUID()}`)
      : null;
  let upgradedPath = finalPath;
  let changed;
  try {
    if (backup) await fs.rename(oldPath, backup);
    else if (replaced) await fs.rm(oldPath, { force: true }).catch(() => {});
    if (replaced) upgradedPath = await takeReplacedFileName(oldPath, finalPath);
    changed = db.transaction(() => {
      const updated = downloadTracker.replaceFinalPath(oldPath, upgradedPath, quality, job.id);
      if (backup && !updated.some((entry) => entry.id === job.upgradeForJobId))
        throw new Error("The original changed during replacement");
      return updated;
    })();
  } catch (error) {
    if (backup) await undoReplacement(oldPath, backup, upgradedPath);
    throw error;
  }
  if (backup)
    await fs.unlink(backup).catch((error) => {
      logger.warn("quality-upgrade", "Could not remove the temporary original", {
        jobId: job.id,
        reason: safeLogDiagnostic(error),
      });
    });
  if (replaced) await keepReplacedSidecars(oldPath, upgradedPath);
  return { changed, upgradedPath, replaced };
}

export async function finalizeQualityUpgradeSuccess(
  upgradeJob: QualityJob,
  finalPath: string,
  quality: AudioQuality | null | undefined,
) {
  const original = downloadTracker.getJob(upgradeJob.upgradeForJobId);
  const oldPath = replaceablePath(original);
  if (!original || !oldPath) return discardUpgrade(upgradeJob, finalPath, original);
  if (upgradeJob.upgradeTarget) {
    quality = await confirmTargetedUpgrade(upgradeJob, original, oldPath, finalPath, quality);
    if (!quality) return discardUpgrade(upgradeJob, finalPath, original);
  }
  const originalDetails = {
    trackName: original.trackName,
    playlistType: original.playlistType,
    qualityTier: original.qualityTier,
  };
  const { changed, upgradedPath, replaced } = await replaceUpgradeFile(
    upgradeJob,
    oldPath,
    finalPath,
    quality,
  );
  if (replaced) {
    await adoptLibraryFileIdentity(upgradedPath, { previousPath: oldPath }).catch((error) => {
      logger.warn("quality-upgrade", "The Library could not follow an upgraded file", {
        jobId: upgradeJob.id,
        reason: safeLogDiagnostic(error),
      });
    });
  }
  downloadTracker.removeJob(upgradeJob.id);
  const playlistIds = [
    ...changed.map((job) => job.playlistType),
    ...flowPlaylistConfig.getStaticPlaylistIdsUsingJobs(changed.map((job) => job.id)),
  ];
  playlistManager.requestPlaylistSync(playlistIds);
  scheduleLibraryScan({ includeReadOnly: false, changedPaths: [oldPath, upgradedPath] });
  recordTrackJobActivity({
    jobId: upgradeJob.id,
    trackName: originalDetails.trackName,
    artistName: original.artistName,
    albumName: original.albumName,
    albumMbid: original.albumMbid,
    playlistId: originalDetails.playlistType,
    title: upgradeJob.manualReplacementSearch
      ? `Re-searched ${originalDetails.trackName}`
      : `Upgraded ${originalDetails.trackName}`,
    subtitle: upgradeJob.manualReplacementSearch
      ? "A replacement recording was added"
      : `${originalDetails.qualityTier || "Unknown"} → ${quality?.tier || "Unknown"}`,
    status: "completed",
    statusLabel: upgradeJob.manualReplacementSearch ? "Replaced" : "Upgraded",
    downloadSource: upgradeJob.downloadSource,
    downloadClient: upgradeJob.downloadClient,
  });
  return upgradedPath;
}

export async function finalizeQualityUpgradeFailure(
  upgradeJob: QualityJob,
  message?: string | null,
) {
  const original = downloadTracker.getJob(upgradeJob.upgradeForJobId);
  if (original && !upgradeJob.manualReplacementSearch && !upgradeJob.upgradeTarget) {
    downloadTracker.markQualityUpgradeChecked(original.id, { missed: true });
  }
  if (upgradeJob.id) downloadTracker.removeJob(upgradeJob.id);
  if (!original) return;
  recordTrackJobActivity({
    jobId: upgradeJob.id,
    trackName: original.trackName,
    artistName: original.artistName,
    albumName: original.albumName,
    albumMbid: original.albumMbid,
    playlistId: original.playlistType,
    title: upgradeJob.manualReplacementSearch
      ? `No replacement found for ${original.trackName}`
      : `No upgrade found for ${original.trackName}`,
    subtitle: String(
      message ||
        (upgradeJob.manualReplacementSearch
          ? "No replacement file was available"
          : "No better file was available"),
    ),
    status: upgradeJob.manualReplacementSearch ? "failed" : "unchanged",
    statusLabel: upgradeJob.manualReplacementSearch ? "No replacement" : "No upgrade",
    downloadSource: upgradeJob.downloadSource,
    downloadClient: upgradeJob.downloadClient,
  });
}
