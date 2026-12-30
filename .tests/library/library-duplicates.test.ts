import "../helpers/unpacedMetadata.ts";
import { afterAll, beforeEach, test } from "vite-plus/test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { signedInAs } from "../helpers/honoApp.ts";

const execFileAsync = promisify(execFile);

const [
  isolatedState,
  { db },
  { dbOps },
  { scanMusicRoot },
  operations,
  { getLibraryFileOperation },
  { resolveDownloadRoot },
  { downloadTracker },
  { flowPlaylistConfig },
  { runLibraryUpkeep },
  { setLibraryUpkeep },
  { profileBytes },
  { default: filesRoute },
] = await setupIsolatedBackend(
  "library-duplicates",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/libraryFileScanner.ts"),
  () => import("../../backend/services/libraryFiles/operations.ts"),
  () => import("../../backend/services/libraryFiles/operationStore.ts"),
  () => import("../../backend/services/downloadPaths.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/libraryFiles/upkeep.ts"),
  () => import("../../backend/services/libraryFiles/upkeepSettings.ts"),
  () => import("../../backend/services/audioProfiles/profile.ts"),
  () => import("../../backend/routes/library/handlers/files.ts"),
);

const root = resolveDownloadRoot();
const HOUR = 60 * 60 * 1000;
const originalSettings = dbOps.getSettings();

// Two voices stepping through scales, so each melody has its own fingerprint.
const melody = (a: number, b: number) =>
  `aevalsrc='0.3*sin(2*PI*t*220*pow(2,mod(${a}*floor(t*4)*floor(t*4)+${b}*floor(t*4),13)/12))` +
  `+0.2*sin(2*PI*t*330*pow(2,mod(${b}*floor(t*3)*floor(t*3)+${a}*floor(t*3)+5,11)/12))':d=12`;
const DRIVE = melody(3, 5);
const LIVE = melody(7, 2);
const OTHER = melody(4, 9);
const MP3 = (kbps: number) => ["-c:a", "libmp3lame", "-b:a", `${kbps}k`];

async function makeSong(
  name: string,
  sound: string,
  tags: Record<string, string>,
  codec: string[] = [],
) {
  const filePath = path.join(root, ...name.split("/"));
  await mkdir(path.dirname(filePath), { recursive: true });
  await execFileAsync("ffmpeg", [
    ...["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-f", "lavfi", "-i", sound],
    ...codec,
    ...Object.entries(tags).flatMap(([key, value]) => ["-metadata", `${key}=${value}`]),
    filePath,
  ]);
  return filePath;
}

const drive = { title: "Night Drive", artist: "The Drivers", album_artist: "The Drivers" };
const onAlbum = (codec: string[] = [], extension = "flac") =>
  makeSong(
    `The Drivers/Roads/01 - Night Drive.${extension}`,
    DRIVE,
    { ...drive, album: "Roads" },
    codec,
  );
const onMix = (codec = MP3(128), tags: Record<string, string> = {}) =>
  makeSong(
    "Various/Rainy Mood/night drive.mp3",
    DRIVE,
    { ...drive, title: "Night Drive (Original Mix)", album: "Rainy Mood", ...tags },
    codec,
  );

const exists = (filePath: string) =>
  stat(filePath).then(
    () => true,
    () => false,
  );
const scan = () => scanMusicRoot({ rootPath: root, source: "aurral" });
const mediaAt = (filePath: string) => {
  const media = db
    .prepare<[string], { track_id: number; album_id: number; key: string; album: string }>(
      `SELECT media.track_id, media.album_id, track.identity_key AS key, album.title AS album
       FROM library_media_files AS media
       JOIN library_tracks AS track ON track.id = media.track_id
       JOIN library_albums AS album ON album.id = media.album_id
       WHERE media.path = ? AND media.available = 1`,
    )
    .get(filePath);
  assert.ok(media, `${filePath} is not in the Library`);
  return media;
};
const count = (table: string, where = "1") =>
  db.prepare<[], number>(`SELECT COUNT(*) FROM ${table} WHERE ${where}`).pluck().get();

async function settle(id: number) {
  for (let slice = 0; slice < 50; slice += 1) {
    if ((await operations.runLibraryFileOperation(id)).done) {
      const operation = getLibraryFileOperation(id);
      assert.ok(operation);
      return operation;
    }
  }
  throw new Error("operation did not settle");
}

async function check() {
  await scan();
  const started = await operations.startDuplicateCheck();
  assert.ok(started);
  return settle(started.id);
}

const itemsOf = (id: number) => {
  const operation = getLibraryFileOperation(id);
  assert.ok(operation);
  return operations.describeLibraryFileOperationItems(operation, {});
};
const onlyItem = (id: number) => {
  const items = itemsOf(id);
  assert.equal(items.length, 1);
  const [item] = items;
  assert.ok(item);
  return item;
};
const keptOf = (item: ReturnType<typeof onlyItem>) =>
  item.copies?.find((copy) => copy.keep)?.path.replaceAll(path.sep, "/");

async function merge(id: number) {
  await operations.applyApprovedItems(id);
  return settle(id);
}

const admin = signedInAs({ id: 1, username: "admin", role: "admin", permissions: {} });
admin.route("/", filesRoute);
const call = async (url: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
  const response = await admin.request(`/library${url}`, {
    method,
    ...(body !== undefined && {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  });
  return { status: response.status, body: await response.json() };
};

const playlistOf = (name: string, filePath: string, withDownload: boolean) => {
  const media = mediaAt(filePath);
  const job = withDownload
    ? downloadTracker.ensureLibraryTrackJob(
        { artistName: "The Drivers", trackName: "Night Drive", albumName: media.album },
        filePath,
      )
    : null;
  return flowPlaylistConfig.createStaticPlaylist({
    name,
    tracks: [
      {
        artistName: "The Drivers",
        trackName: `Night Drive on ${name}`,
        albumName: media.album,
        libraryTrackId: media.track_id,
        libraryAlbumId: media.album_id,
        ...(job && { canonicalJobId: job.id }),
      },
    ],
  }).id;
};
const entriesOf = (playlistId: string) =>
  db
    .prepare<[string], { track: number; album: number; job: string | null; name: string }>(
      `SELECT library_track_id AS track, library_album_id AS album, canonical_job_id AS job,
         track_name AS name
       FROM playlist_tracks WHERE playlist_id = ?`,
    )
    .all(playlistId);

beforeEach(async () => {
  await rm(root, { recursive: true, force: true });
  resetDatabase(db);
  dbOps.updateSettings(originalSettings);
  db.prepare(
    "INSERT INTO users (id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')",
  ).run();
});

afterAll(async () => {
  dbOps.updateSettings(originalSettings);
  await cleanupIsolatedState(isolatedState);
});

test("copies are found by sound across albums and file types, and nothing changes yet", async () => {
  const best = await onAlbum();
  const extra = await onMix();
  const live = await makeSong("The Drivers/Live/01 - Night Drive.flac", LIVE, {
    ...drive,
    album: "Live",
  });
  await makeSong("The Drivers/Roads/02 - Home.flac", OTHER, {
    ...drive,
    title: "Home",
    album: "Roads",
    track: "2",
  });
  const before = await Promise.all([best, extra, live].map((file) => readFile(file)));

  const operation = await check();

  assert.equal(operation.status, "review");
  const item = onlyItem(operation.id);
  assert.equal(item.status, "proposed");
  assert.equal(item.approved, true);
  assert.equal(keptOf(item), "The Drivers/Roads/01 - Night Drive.flac");
  assert.deepEqual(
    item.copies?.map((copy) => [copy.path.replaceAll(path.sep, "/"), copy.album, copy.lossless]),
    [
      ["The Drivers/Roads/01 - Night Drive.flac", "Roads", true],
      ["Various/Rainy Mood/night drive.mp3", "Rainy Mood", false],
    ],
  );
  assert.equal(item.copies?.[1]?.kbps, 128);
  const after = await Promise.all([best, extra, live].map((file) => readFile(file)));
  assert.ok(after.every((bytes, index) => before[index]?.equals(bytes)));
});

test("the copy with the higher bitrate stays, whatever album it is on", async () => {
  await onAlbum(MP3(128), "mp3");
  await onMix(MP3(320));
  const operation = await check();
  assert.equal(keptOf(onlyItem(operation.id)), "Various/Rainy Mood/night drive.mp3");
});

test("a merged song stays in every playlist, and undo gives each playlist its copy back", async () => {
  const best = await onAlbum();
  const extra = await onMix();
  await scan();
  const extraBefore = mediaAt(extra);
  const roadTrip = playlistOf("Road Trip", best, false);
  const rainy = playlistOf("Rainy", extra, true);
  const rainyJob = entriesOf(rainy)[0]?.job;
  db.prepare(
    "INSERT INTO subsonic_stars (user_id, entity_kind, entity_key, created_at) VALUES (1, 'song', ?, 1)",
  ).run(extraBefore.key);
  db.prepare(
    `INSERT INTO play_events (user_id, track_id, title, artist, played_at, source, created_at)
     VALUES (1, 'x', 'Night Drive (Original Mix)', 'The Drivers', 1, 'web', 1)`,
  ).run();

  const operation = await check();
  const finished = await merge(operation.id);

  assert.equal(finished.status, "complete");
  assert.equal(onlyItem(operation.id).status, "done");
  assert.equal(await exists(extra), false);
  assert.equal(await exists(path.dirname(extra)), false);
  const kept = mediaAt(best);
  assert.equal(count("library_media_files"), 1);
  assert.equal(count("library_albums"), 1);
  for (const [playlist, name] of [
    [roadTrip, "Night Drive on Road Trip"],
    [rainy, "Night Drive on Rainy"],
  ] as const) {
    const [entry, ...others] = entriesOf(playlist);
    assert.deepEqual(others, []);
    assert.equal(entry?.name, name);
    assert.equal(entry?.track, kept.track_id);
    assert.equal(entry?.album, kept.album_id);
  }
  assert.equal(downloadTracker.getJob(rainyJob)?.finalPath, best);
  assert.equal(count("subsonic_stars", `entity_key = '${kept.key}'`), 1);
  assert.equal(count("subsonic_stars"), 1);
  assert.equal(count("play_events", "title = 'Night Drive'"), 1);

  await scan();
  assert.equal(count("library_media_files", "available = 1"), 1);

  await operations.undoItems(operation.id);
  await settle(operation.id);

  assert.equal(onlyItem(operation.id).status, "undone");
  assert.equal(await exists(extra), true);
  const back = mediaAt(extra);
  assert.equal(back.key, extraBefore.key);
  assert.equal(back.album, "Rainy Mood");
  assert.deepEqual(entriesOf(rainy), [
    { track: back.track_id, album: back.album_id, job: rainyJob, name: "Night Drive on Rainy" },
  ]);
  assert.equal(entriesOf(roadTrip)[0]?.track, mediaAt(best).track_id);
  assert.equal(downloadTracker.getJob(rainyJob)?.finalPath, extra);
  assert.equal(count("subsonic_stars", `entity_key = '${back.key}'`), 1);
  assert.deepEqual(
    (await readdir(root)).filter((name) => name.startsWith(".")),
    [],
  );
});

test("a copy under another name is found by its sound profile and waits for a look", async () => {
  const named = await onAlbum();
  const unnamed = await makeSong("Various/Downloads/track 07.mp3", DRIVE, {}, MP3(320));
  await scan();
  const features = Buffer.alloc(profileBytes, 1);
  for (const file of [named, unnamed]) {
    db.prepare(
      `INSERT OR REPLACE INTO audio_profiles (file_id, bpm, features)
       SELECT id, 120, ? FROM library_media_files WHERE path = ?`,
    ).run(features, file);
  }
  const operation = await check();
  const item = onlyItem(operation.id);
  assert.equal(item.status, "uncertain");
  assert.equal(item.approved, false);
  assert.match(item.reason ?? "", /names differ/iu);
});

test("another copy can be picked, and only ticked songs are merged", async () => {
  const flac = await onAlbum();
  const mp3 = await onMix();
  const operation = await check();
  const { id } = operation;
  const [item] = (await call(`/files/operations/${id}/items?status=proposed`)).body.items;
  const other = item.copies.find((copy: { keep: boolean }) => !copy.keep);

  assert.equal(
    (await call(`/files/operations/${id}/keep`, { position: item.position, copy: 99_999 })).status,
    404,
  );
  const picked = await call(`/files/operations/${id}/keep`, {
    position: item.position,
    copy: other.id,
  });
  assert.equal(picked.status, 200);
  assert.equal(keptOf(onlyItem(id)), "Various/Rainy Mood/night drive.mp3");

  await call(`/files/operations/${id}/approval`, { status: "proposed", approved: false });
  await operations.applyApprovedItems(id);
  assert.equal(getLibraryFileOperation(id)?.status, "review");
  await call(`/files/operations/${id}/approval`, { status: "proposed", approved: true });
  assert.equal((await call(`/files/operations/${id}/apply`, {})).status, 200);
  await settle(id);

  assert.equal(await exists(flac), false);
  assert.equal(await exists(mp3), true);
  assert.equal((await call(`/files/operations/${id}/undo`, {})).status, 200);
  await settle(id);
  assert.equal(await exists(flac), true);
});

test("a copy on an album you asked for waits for a look and is not downloaded again", async () => {
  await onAlbum();
  const extra = await onMix();
  await scan();
  const { album_id: albumId } = mediaAt(extra);
  db.prepare(
    `INSERT INTO library_management (entity_kind, entity_id, monitor_mode, created_at, updated_at)
     VALUES ('album', ?, 'all', 1, 1)
     ON CONFLICT DO UPDATE SET monitor_mode = 'all'`,
  ).run(albumId);
  db.prepare("UPDATE library_album_tracks SET monitored = 1").run();

  const operation = await check();
  const item = onlyItem(operation.id);
  assert.equal(item.status, "uncertain");
  assert.match(item.reason ?? "", /“Rainy Mood”/u);
  await call(`/files/operations/${operation.id}/approval`, { status: "uncertain", approved: true });
  await merge(operation.id);

  assert.equal(count("library_album_tracks", `album_id = ${albumId}`), 1);
  assert.equal(count("library_album_tracks", `album_id = ${albumId} AND monitored = 1`), 0);
  await operations.undoItems(operation.id);
  await settle(operation.id);
  assert.equal(count("library_album_tracks", `album_id = ${albumId}`), 1);
  assert.equal(count("library_album_tracks", `album_id = ${albumId} AND monitored = 1`), 1);
});

test("a copy that changed after the check is left alone", async () => {
  await onAlbum();
  const extra = await onMix();
  const operation = await check();
  await appendFile(extra, "x");
  await merge(operation.id);
  const item = onlyItem(operation.id);
  assert.equal(item.status, "skipped");
  assert.match(item.reason ?? "", /Find duplicates again/u);
  assert.equal(await exists(extra), true);
  assert.equal(count("library_media_files", "available = 1"), 2);
});

test("a damaged file is named and never merged", async () => {
  await onAlbum();
  const damaged = await onMix();
  await scan();
  await rm(damaged);
  await mkdir(path.dirname(damaged), { recursive: true });
  await appendFile(damaged, "not music");
  const started = await operations.startDuplicateCheck();
  assert.ok(started);
  const item = onlyItem((await settle(started.id)).id);
  assert.equal(item.status, "failed");
  assert.match(item.reason ?? "", /may be damaged/u);
  assert.equal(await exists(damaged), true);
});

test("songs in a read-only folder are never merged", async (t) => {
  const best = await onAlbum();
  const extra = await onMix();
  t.onTestFinished(() => dbOps.setJSONSetting("readOnlyFolders", []));
  dbOps.setJSONSetting("readOnlyFolders", [path.dirname(extra)]);
  assert.deepEqual(itemsOf((await check()).id), []);

  dbOps.setJSONSetting("readOnlyFolders", []);
  const operation = await check();
  assert.equal(onlyItem(operation.id).status, "proposed");
  dbOps.setJSONSetting("readOnlyFolders", [path.dirname(extra)]);
  await merge(operation.id);
  assert.equal(onlyItem(operation.id).status, "skipped");
  assert.equal(await exists(extra), true);
  assert.equal(await exists(best), true);
});

test("lyrics stay with the kept copy, and covers leave and return with a folder's last song", async () => {
  const best = await onAlbum();
  const extra = await onMix();
  const cover = path.join(path.dirname(extra), "cover.jpg");
  const lyrics = path.join(path.dirname(extra), "night drive.lrc");
  await writeFile(cover, "cover");
  await writeFile(lyrics, "[00:01.00]Drive");
  const operation = await check();
  await merge(operation.id);
  assert.equal(await exists(path.dirname(extra)), false);
  assert.equal(await readFile(best.replace(/\.flac$/u, ".lrc"), "utf8"), "[00:01.00]Drive");

  await operations.undoItems(operation.id);
  await settle(operation.id);
  assert.equal(await readFile(cover, "utf8"), "cover");
  assert.equal(await readFile(lyrics, "utf8"), "[00:01.00]Drive");
});

test("one merged song can be put back while the others stay merged", async () => {
  await onAlbum();
  const drive1 = await onMix();
  const home = { ...drive, title: "Home" };
  await makeSong("The Drivers/Roads/02 - Home.flac", OTHER, { ...home, album: "Roads" });
  const home1 = await makeSong(
    "Various/Rainy Mood/home.mp3",
    OTHER,
    { ...home, album: "Rainy Mood" },
    MP3(128),
  );
  const operation = await check();
  await merge(operation.id);
  const { body } = await call("/files/duplicates/merged?limit=1");
  assert.equal(body.total, 2);
  assert.equal(body.items.length, 1);
  const both = (await call("/files/duplicates/merged")).body.items;
  const song = both.find(({ copies }: { copies: { title: string }[] }) =>
    copies.some(({ title }) => title === "Home"),
  );
  assert.equal(song.operationId, operation.id);

  const undo = { positions: [song.position] };
  assert.equal((await call(`/files/operations/${operation.id}/undo`, undo)).status, 200);
  await settle(operation.id);

  assert.equal(await exists(home1), true);
  assert.equal(await exists(drive1), false);
  assert.equal((await call("/files/duplicates/merged")).body.total, 1);
  assert.equal((await call(`/files/operations/${operation.id}/undo`, undo)).status, 409);
});

test("removed copies can be deleted for good", async () => {
  await onAlbum();
  await onMix();
  const operation = await check();
  await merge(operation.id);
  const { removed } = (await call("/files/duplicates")).body;
  assert.equal(removed.files, 1);
  assert.ok(removed.bytes > 0);

  const cleared = await call("/files/duplicates/removed", undefined, "DELETE");

  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.body.removed, { files: 0, bytes: 0 });
  assert.deepEqual(
    (await readdir(root)).filter((name) => name.startsWith(".")),
    [],
  );
  assert.equal((await call(`/files/operations/${operation.id}/undo`, {})).status, 409);
});

const runUpkeep = async (now = Date.now()) => {
  // The scan a merge asks for never runs here, and would hold the next check.
  db.prepare("DELETE FROM jobs").run();
  await runLibraryUpkeep(now);
  const id = db
    .prepare<[], number>("SELECT id FROM library_file_operations ORDER BY id DESC LIMIT 1")
    .pluck()
    .get();
  return id ? settle(id) : null;
};

test("on a schedule, sure copies are merged and the others wait", async () => {
  const best = await onAlbum();
  const extra = await onMix();
  const named = await makeSong(
    "Various/Rainy Mood/home.mp3",
    OTHER,
    { ...drive, title: "Home", album: "Rainy Mood" },
    MP3(128),
  );
  await scan();
  assert.equal(await runUpkeep(), null);

  const daily = { kind: "duplicates", everyHours: 24 };
  assert.equal((await call("/files/upkeep", { ...daily, everyHours: 5 }, "PUT")).status, 400);
  assert.equal((await call("/files/upkeep", daily, "PUT")).status, 200);
  const first = await runUpkeep();

  assert.ok(first);
  assert.equal(first.status, "complete");
  assert.equal(await exists(extra), false);
  assert.equal(await exists(best), true);
  assert.equal((await call("/files/duplicates")).body.everyHours, 24);

  await runUpkeep(Date.now() + 25 * HOUR);
  assert.equal(count("library_file_operations"), 1);

  const doubtful = await makeSong("Various/Later/x.flac", OTHER, {
    title: "Home (Instrumental)",
    artist: "The Drivers",
    album: "Later",
  });
  await scan();
  await runUpkeep(Date.now() + HOUR);
  assert.equal(count("library_file_operations"), 1);
  db.prepare("UPDATE audio_profiles SET bpm = 120, features = ?").run(
    Buffer.alloc(profileBytes, 1),
  );
  const second = await runUpkeep(Date.now() + 25 * HOUR);
  assert.equal(second?.status, "review");
  assert.equal(onlyItem(second.id).status, "uncertain");

  const third = await makeSong("The Drivers/Single/night drive.mp3", DRIVE, drive, MP3(192));
  await scan();
  const last = await runUpkeep(Date.now() + 50 * HOUR);
  assert.ok(last);
  assert.notEqual(last.id, second.id);
  assert.equal(await exists(third), false);
  assert.deepEqual(
    itemsOf(last.id)
      .map(({ status }) => status)
      .toSorted(),
    ["done", "uncertain"],
  );
  assert.equal(last.status, "review");
  assert.equal(await exists(named), true);
  assert.equal(await exists(doubtful), true);
});

test("a copy you put back is not merged again, and a list you are reviewing stays", async () => {
  await onAlbum();
  const extra = await onMix();
  const another = await makeSong(
    "Various/Road Trip/night drive.mp3",
    DRIVE,
    { ...drive, album: "Road Trip" },
    MP3(192),
  );
  const operation = await check();
  await merge(operation.id);
  assert.equal(await exists(another), false);
  await operations.undoItems(operation.id);
  await settle(operation.id);
  setLibraryUpkeep("duplicates", 24);

  const automatic = await runUpkeep(Date.now() + 25 * HOUR);
  assert.ok(automatic);
  assert.notEqual(automatic.id, operation.id);
  assert.deepEqual(itemsOf(automatic.id), []);
  assert.equal(await exists(extra), true);
  assert.equal(await exists(another), true);

  const items = itemsOf((await check()).id);
  assert.equal(items.length, 2);
  for (const item of items) {
    assert.equal(item.status, "uncertain");
    assert.match(item.reason ?? "", /put .*back/iu);
  }

  await makeSong("The Drivers/Single/night drive.mp3", DRIVE, drive, MP3(192));
  await scan();
  const later = Date.now() + 50 * HOUR;
  db.prepare("UPDATE library_file_operation_items SET updated_at = ?").run(later - 60_000);
  const before = count("library_file_operations");
  await runLibraryUpkeep(later);
  assert.equal(count("library_file_operations"), before);
});
