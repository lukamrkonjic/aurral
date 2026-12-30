import { afterAll, beforeEach, test, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import fs, { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";
import { releaseManifest } from "../helpers/releaseFixture.ts";
import { createDefaultQualityProfile } from "../../backend/services/qualityProfileModel.ts";
import { writeFlacFixture } from "../helpers/flacFixture.ts";
import { createTrackedJob, trackedJob } from "./fixtures.ts";
import type { PipelinePayload } from "../../backend/services/downloadPipeline.ts";

const [
  state,
  { db },
  { dbOps },
  { DownloadTracker, downloadTracker: tracker },
  { buildNextSourcePayload, processPipelinePayload },
  { resolveDownloadRoot },
  { validateParsedQuality, getQualityProfile },
  { finalizeQualityUpgradeSuccess },
] = await setupIsolatedBackend(
  "bitrate-upgrade",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/downloadPipeline.ts"),
  () => import("../../backend/services/downloadFolderConfig.ts"),
  () => import("../../backend/services/qualityProfile.ts"),
  () => import("../../backend/services/qualityUpgradeOutcome.ts"),
);

async function targetFor(job: { finalPath: string | null }, minimumKbps = 320) {
  assert.ok(job.finalPath);
  const { size, mtimeMs } = await lstat(job.finalPath);
  return { sourceId: "slskd", minimumKbps, original: { path: job.finalPath, size, mtimeMs } };
}

function configure(slskd = true) {
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    qualityProfile: createDefaultQualityProfile(),
    integrations: {
      slskd: { enabled: slskd, url: "http://127.0.0.1:9" },
      deemix: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
}

beforeEach(async () => {
  await resetDatabase(db);
  tracker.clearAll();
  configure();
  await mkdir(resolveDownloadRoot(), { recursive: true });
});

afterAll(() => cleanupIsolatedState(state));

async function original(title: string, bitrate = 128) {
  const file = path.join(resolveDownloadRoot(), title + ".mp3");
  await writeFile(file, "original");
  const id = createTrackedJob(
    tracker,
    {
      artistName: "The Band",
      trackName: title,
      durationMs: 200,
      albumMbid: "group",
      albumName: "Album",
    },
    "library",
  );
  tracker.setDone(id, file);
  tracker.updateQuality(id, {
    tier: bitrate < 128 ? null : "mp3-128",
    bitrateKbps: bitrate,
    format: "mp3",
  });
  return trackedJob(tracker, id);
}

const mp3 = (bitrate: number) => ({
  format: { container: "MPEG", bitrate: bitrate * 1000, lossless: false },
});

test("a restarted target stays isolated from the album and cannot fall back to another source", async () => {
  const first = await original("First");
  const locked = tracker.addUpgradeJob(first, await targetFor(first));
  const automatic = tracker.addUpgradeJob(await original("Second"));
  assert.ok(locked && automatic);
  assert.equal(tracker.addUpgradeJob(first, await targetFor(first)), null);
  const release = await releaseManifest({
    id: "group",
    title: "Album",
    artist: "The Band",
    releases: [{ id: "release", tracks: ["First", "Second"] }],
  });
  const queued: PipelinePayload[] = [];
  const restarted = new DownloadTracker({ enqueuePipeline: (step) => queued.push(step) });
  assert.equal(restarted.enqueueDownloadPipeline(automatic, { release }), true);
  const automaticStep = queued[0];
  assert.ok(automaticStep);
  assert.deepEqual(automaticStep.albumGroupJobIds, [automatic]);
  assert.equal(buildNextSourcePayload(automaticStep, "slskd")?.source, "deemix");
  assert.equal(restarted.enqueueDownloadPipeline(locked, { release }), true);
  const step = queued[1];
  assert.ok(step);
  assert.deepEqual(step.allowedSources, ["slskd"]);
  const resumed = { ...step, allowedSources: null };
  assert.equal(buildNextSourcePayload(resumed)?.source, "slskd");
  assert.equal(buildNextSourcePayload(resumed, "slskd"), null);
  configure(false);
  assert.equal(buildNextSourcePayload(resumed), null);
  assert.equal(await processPipelinePayload(resumed), null);
  assert.equal(tracker.getJob(locked), null);
  assert.equal(trackedJob(tracker, first.id).qualityUpgradeMisses, 0);
  assert.equal(await readFile(first.finalPath!, "utf8"), "original");
});

test("the selected minimum overrides the automatic cutoff for untiered originals, while retaining enabled formats", async () => {
  const first = await original("Quiet", 32);
  assert.ok(tracker.addUpgradeJob(first, await targetFor(first)));
  const options = { upgradeForJobId: first.id };
  assert.equal(validateParsedQuality(mp3(319), "new.mp3", options).valid, false);
  assert.equal(validateParsedQuality(mp3(320), "new.mp3", options).valid, true);
  const flac = { sampleRate: 44100, bitsPerSample: 16 };
  assert.equal(validateParsedQuality({ format: flac }, "new.flac", options).valid, false);
  assert.equal(
    validateParsedQuality(
      { format: { ...flac, container: "FLAC", lossless: true } },
      "new.flac",
      options,
    ).valid,
    true,
  );
  const profile = getQualityProfile();
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    qualityProfile: { ...profile, enabled: ["flac-standard"] },
  });
  assert.equal(validateParsedQuality(mp3(320), "new.mp3", options).valid, false);
});

test("bitrate is measured within a tier, and an insufficient file never replaces the original", async () => {
  const first = await original("Variable");
  const id = tracker.addUpgradeJob(first, await targetFor(first, 160));
  assert.ok(id);
  const options = { upgradeForJobId: first.id };
  const lower = validateParsedQuality(mp3(159), "new.mp3", options);
  assert.equal(lower.valid, false);
  assert.equal(validateParsedQuality(mp3(160), "new.mp3", options).valid, true);
  tracker.updateDownloadMetadata(id, { downloadSource: "slskd" });
  const candidate = path.join(resolveDownloadRoot(), "insufficient.mp3");
  await writeFile(candidate, "insufficient");
  await finalizeQualityUpgradeSuccess(trackedJob(tracker, id), candidate, lower.quality);
  assert.equal(trackedJob(tracker, first.id).finalPath, first.finalPath);
  assert.equal(await readFile(first.finalPath!, "utf8"), "original");
});

test("source, current file identity and committed audio are rechecked before replacing", async () => {
  for (const reason of ["changed", "different provider", "bad audio", "verified"]) {
    const first = await original(reason);
    const id = tracker.addUpgradeJob(first, await targetFor(first));
    assert.ok(id);
    tracker.updateDownloadMetadata(id, {
      downloadSource: reason === "different provider" ? "deemix" : "slskd",
    });
    const candidate = path.join(resolveDownloadRoot(), reason + ".flac");
    if (reason === "bad audio") await writeFile(candidate, "not audio");
    else await writeFlacFixture(candidate, { title: reason, artist: "The Band" });
    if (reason === "changed") await writeFile(first.finalPath!, "edited original");
    await finalizeQualityUpgradeSuccess(trackedJob(tracker, id), candidate, {
      format: "flac",
      tier: "flac-standard",
      sampleRate: 44100,
      bitDepth: 16,
      bitrateKbps: null,
    });
    const saved = trackedJob(tracker, first.id);
    assert.equal(tracker.getJob(id), null);
    if (reason === "verified") {
      assert.equal(saved.finalPath, candidate);
      assert.equal(saved.qualityTier, "flac-standard");
      assert.equal(saved.downloadSource, "slskd");
      await assert.rejects(lstat(first.finalPath!), { code: "ENOENT" });
    } else {
      assert.equal(saved.finalPath, first.finalPath);
      assert.equal(
        await readFile(first.finalPath!, "utf8"),
        reason === "changed" ? "edited original" : "original",
      );
      await assert.rejects(lstat(candidate), { code: "ENOENT" });
    }
  }
});

test("failure to update references rolls back the file and database together", async () => {
  const first = await original("Rollback");
  const id = tracker.addUpgradeJob(first, await targetFor(first));
  assert.ok(id);
  tracker.updateDownloadMetadata(id, { downloadSource: "slskd" });
  const candidate = path.join(resolveDownloadRoot(), "Rollback.flac");
  await writeFlacFixture(candidate, { title: "Rollback", artist: "The Band" });
  db.exec(`CREATE TEMP TRIGGER fail_upgrade BEFORE UPDATE OF final_path ON download_jobs
    WHEN OLD.status = 'done' BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END`);
  try {
    await assert.rejects(
      finalizeQualityUpgradeSuccess(trackedJob(tracker, id), candidate, {
        format: "flac",
        tier: "flac-standard",
        sampleRate: 44100,
        bitDepth: 16,
        bitrateKbps: null,
      }),
      /fixture write failure/,
    );
  } finally {
    db.exec("DROP TRIGGER fail_upgrade");
  }
  assert.equal(trackedJob(tracker, first.id).finalPath, first.finalPath);
  assert.equal(await readFile(first.finalPath!, "utf8"), "original");
  // The step runs again after an error, so a file left here would become
  // another copy of the song in the Library with every attempt.
  await assert.rejects(lstat(candidate), { code: "ENOENT" });
});

test("an original that cannot be moved stays, without an extra copy beside it", async () => {
  const first = await original("Locked");
  const id = tracker.addUpgradeJob(first, await targetFor(first));
  assert.ok(id);
  tracker.updateDownloadMetadata(id, { downloadSource: "slskd" });
  const candidate = path.join(resolveDownloadRoot(), "Locked.flac");
  await writeFlacFixture(candidate, { title: "Locked", artist: "The Band" });
  const denied = Object.assign(new Error("permission denied"), { code: "EACCES" });
  const rename = vi.spyOn(fs, "rename").mockRejectedValueOnce(denied);
  try {
    await assert.rejects(
      finalizeQualityUpgradeSuccess(trackedJob(tracker, id), candidate, {
        format: "flac",
        tier: "flac-standard",
        sampleRate: 44100,
        bitDepth: 16,
        bitrateKbps: null,
      }),
      { code: "EACCES" },
    );
  } finally {
    rename.mockRestore();
  }
  assert.equal(trackedJob(tracker, first.id).finalPath, first.finalPath);
  assert.equal(await readFile(first.finalPath!, "utf8"), "original");
  await assert.rejects(lstat(candidate), { code: "ENOENT" });
});

test("a resumed step assigned to a different source fails before dispatch", async () => {
  const first = await original("Interrupted");
  const id = tracker.addUpgradeJob(first, await targetFor(first));
  assert.ok(id);
  const queued: PipelinePayload[] = [];
  const restarted = new DownloadTracker({ enqueuePipeline: (step) => queued.push(step) });
  assert.equal(restarted.enqueueDownloadPipeline(id), true);
  const step = queued[0];
  assert.ok(step && !step.source);
  assert.equal(await processPipelinePayload({ ...step, source: "deemix" }), null);
  assert.equal(tracker.getJob(id), null);
  assert.equal(await readFile(first.finalPath!, "utf8"), "original");
});

test("a correct bitrate cannot bypass automatic recording identity checks", async () => {
  const { validateDownloadedTrackFile } =
    await import("../../backend/services/trackMatching/postDownloadValidator.ts");
  const first = await original("Expected title");
  const id = tracker.addUpgradeJob(first, await targetFor(first));
  assert.ok(id);
  const candidate = path.join(resolveDownloadRoot(), "Mismatched.flac");
  await writeFlacFixture(candidate, { title: "Something else", artist: "Different artist" });
  const verdict = await validateDownloadedTrackFile({
    request: trackedJob(tracker, id),
    filePath: candidate,
    source: "soulseek",
  });
  assert.equal(verdict.quality?.tier, "flac-standard");
  assert.equal(verdict.valid, false);
  assert.equal(verdict.blocked, false);
  assert.equal(await readFile(first.finalPath!, "utf8"), "original");
});

test("review approval checks the actual file and reports rejection when the original changed", async () => {
  const { approveBlockedJob } =
    await import("../../backend/services/downloadJobs/blockedJobReview.ts");
  for (const name of ["Approved", "Stale", "Rejected"]) {
    const first = await original(name);
    const id = tracker.addUpgradeJob(first, await targetFor(first));
    assert.ok(id);
    tracker.setDownloading(id);
    tracker.updateDownloadMetadata(id, { downloadSource: "deemix" });
    const staging = path.join(state.baseDir, name + ".flac");
    await writeFlacFixture(staging, { title: name, artist: "The Band", album: "Album" });
    tracker.setBlocked(id, "Review", staging);
    if (name === "Stale") await writeFile(first.finalPath!, "updated");
    if (name !== "Rejected") tracker.updateDownloadMetadata(id, { downloadSource: "slskd" });
    const outcome = await approveBlockedJob(id);
    const current = trackedJob(tracker, first.id);
    if (name === "Approved") {
      assert.equal(outcome.status, 200);
      assert.equal(outcome.path, current.finalPath);
      assert.equal(current.qualityTier, "flac-standard");
    } else {
      assert.equal(outcome.status, 409);
      assert.equal(current.finalPath, first.finalPath);
      assert.equal(
        await readFile(first.finalPath!, "utf8"),
        name === "Stale" ? "updated" : "original",
      );
    }
  }
});

test("Soulseek keeps searching past peers below the requested bitrate", async () => {
  const { hasSlskdSearchCandidates } = await import("../../backend/services/slskdOrchestrator.ts");
  const track = {
    artistName: "Mirror Compass",
    trackName: "Blue Window",
    albumName: "Quiet Hours",
  };
  function enough(bitrate: number, minimumKbps: number) {
    const files = ["a", "b", "c"].map((user) => ({
      user,
      file: "Music/Mirror Compass/Quiet Hours/01 Blue Window.mp3",
      bitrate,
      slots: 1,
      speed: 700000,
    }));
    return hasSlskdSearchCandidates(files, track, {
      qualityProfile: getQualityProfile(minimumKbps),
      minimumKbps,
      upgrade: true,
      currentTier: null,
    });
  }
  assert.equal(enough(256, 320), false);
  assert.equal(enough(320, 320), true);
  assert.equal(enough(128, 160), false);
  assert.equal(enough(160, 160), true);
});
