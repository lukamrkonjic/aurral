import { afterAll, beforeEach, test } from "vite-plus/test";
import assert from "node:assert/strict";
import { access, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { signedInAs } from "../helpers/honoApp.ts";

const [
  isolatedState,
  { db },
  { resolveDownloadRoot },
  { default: filesRoute },
  { dbOps },
  { downloadTracker },
] = await setupIsolatedBackend(
  "low-bitrate-files",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/downloadPaths.ts"),
  () => import("../../backend/routes/library/handlers/files.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
);
const root = resolveDownloadRoot();

function addFile(
  name: string,
  quality: { format: string; bitrate: number } | null,
  { source = "aurral", available = 1 } = {},
) {
  const now = Date.now();
  const track = db
    .prepare(
      `INSERT INTO library_tracks (identity_key, title, artist_name, created_at, updated_at)
       VALUES (?, ?, 'Artist', ?, ?)`,
    )
    .run(name, name, now, now).lastInsertRowid;
  db.prepare(
    `INSERT INTO library_media_files
       (track_id, source, path, size, quality_json, available, created_at, updated_at)
     VALUES (?, ?, ?, 1, ?, ?, ?, ?)`,
  ).run(
    track,
    source,
    path.join(root, name),
    quality && JSON.stringify(quality),
    available,
    now,
    now,
  );
}

const app = signedInAs({ id: 1, username: "admin", role: "admin", permissions: {} });
app.route("/", filesRoute);
const list = async (query: string) => {
  const response = await app.request(`/library/files/low-bitrate?${query}`);
  return { status: response.status, body: await response.json() };
};
const names = (body: { items: { path: string }[] }) => body.items.map((item) => item.path);

beforeEach(() => {
  resetDatabase(db);
  addFile("128.mp3", { format: "MPEG 1 Layer 3", bitrate: 128_000 });
  addFile("256.m4a", { format: "MPEG-4/AAC", bitrate: 256_010 });
  addFile("almost-320.m4a", { format: "MPEG-4/AAC", bitrate: 319_998 });
  addFile("320.mp3", { format: "MPEG 1 Layer 3", bitrate: 320_000 });
  addFile("quiet.flac", { format: "FLAC", bitrate: 210_000 });
  addFile("quiet.m4a", { format: "ALAC", bitrate: 250_000 });
  addFile("unknown.mp3", null);
  addFile("gone.mp3", { format: "MPEG 1 Layer 3", bitrate: 96_000 }, { available: 0 });
  addFile("read-only.mp3", { format: "MPEG 1 Layer 3", bitrate: 96_000 }, { source: "folder" });
});

afterAll(() => cleanupIsolatedState(isolatedState));

test("lists Aurral's own lossy files below the minimum, lowest first", async () => {
  const { body } = await list("");
  assert.deepEqual(names(body), ["128.mp3", "256.m4a"]);
  assert.equal(body.total, 2);
  assert.deepEqual(
    { ...body.items[0], id: 0 },
    {
      id: 0,
      title: "128.mp3",
      artist: "Artist",
      album: null,
      kbps: 128,
      format: "MP3",
      path: "128.mp3",
    },
  );
  assert.deepEqual(names((await list("minimum=192")).body), ["128.mp3"]);
  assert.deepEqual(names((await list("minimum=128")).body), []);
});

test("pages through the list and refuses a bad minimum", async () => {
  const { body } = await list("limit=1&offset=1");
  assert.deepEqual(names(body), ["256.m4a"]);
  assert.equal(body.total, 2);
  assert.equal((await list("minimum=abc")).status, 400);
});

async function linkSongs() {
  await mkdir(root, { recursive: true });
  db.exec(`
    INSERT INTO library_artists (id, identity_key, name, created_at, updated_at)
      VALUES (1, 'artist', 'Artist', 1, 1);
    INSERT INTO library_albums (id, identity_key, artist_id, title, created_at, updated_at)
      VALUES (1, 'album', 1, 'Album', 1, 1);
    INSERT INTO library_album_tracks (album_id, track_id, disc_number, track_number, monitored, created_at)
      SELECT 1, id, 1, id, 1, 1 FROM library_tracks;
    UPDATE library_media_files SET album_id = 1;
  `);
  for (const { path: file } of db
    .prepare<[], { path: string }>("SELECT path FROM library_media_files")
    .all()) {
    await writeFile(file, "x");
  }
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    integrations: { slskd: { enabled: true, url: "http://127.0.0.1:9" }, ytdlp: { enabled: true } },
  });
}

function replace(snapshot: string, overrides: Record<string, unknown> = {}, client = app) {
  return client.request("/library/files/low-bitrate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      minimum: 320,
      sourceId: "slskd",
      targetKbps: 320,
      snapshot,
      ...overrides,
    }),
  });
}

test("queues the confirmed list across all pages once and records the explicit target", async () => {
  for (let i = 0; i < 51; i++) addFile(`quiet-${i}.mp3`, { format: "MP3", bitrate: 32_000 });
  await linkSongs();
  const { body } = await list("limit=1");
  assert.deepEqual(body.providers, [{ id: "slskd", name: "Soulseek" }]);
  assert.equal(body.items.length, 1);
  assert.equal(body.total, 53);
  const result = await replace(body.snapshot);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { total: 53, queued: 53, skipped: 0, alreadyQueued: 0 });
  const pending = downloadTracker.getAll().filter((job) => job.upgradeForJobId);
  assert.equal(pending.length, 53);
  for (const job of pending) {
    assert.equal(job.upgradeTarget?.sourceId, "slskd");
    assert.equal(job.upgradeTarget?.minimumKbps, 320);
    assert.equal(
      downloadTracker.getJob(job.upgradeForJobId)?.finalPath,
      job.upgradeTarget?.original.path,
    );
  }
  const again = await replace((await list("")).body.snapshot);
  assert.deepEqual(await again.json(), { total: 53, queued: 0, skipped: 0, alreadyQueued: 53 });
});

test("selecting a file leaves the newer copy of that same track alone", async () => {
  await linkSongs();
  const other = path.join(root, "other.mp3");
  await writeFile(other, "x");
  db.prepare(`INSERT INTO library_media_files
    (track_id, album_id, source, path, size, quality_json, available, created_at, updated_at)
    SELECT track_id, album_id, source, ?, size, quality_json, available, created_at+1, updated_at
    FROM library_media_files WHERE path = ?`).run(other, path.join(root, "128.mp3"));
  const { body } = await list("minimum=160");
  const result = await replace(body.snapshot, { minimum: 160, fileId: body.items[0].id });
  assert.deepEqual(await result.json(), { total: 1, queued: 1, skipped: 0, alreadyQueued: 0 });
  assert.ok(downloadTracker.findActiveUpgradeJob({ finalPath: path.join(root, "128.mp3") }));
  assert.equal(downloadTracker.findActiveUpgradeJob({ finalPath: other }), null);
});

test("rejects stale confirmations, out-of-list IDs, invalid targets, unsupported providers and non-admins", async () => {
  await linkSongs();
  const { body } = await list("");
  const member = signedInAs({ id: 2, username: "member", role: "user", permissions: {} });
  member.route("/", filesRoute);
  assert.equal((await replace(body.snapshot, {}, member)).status, 403);
  assert.equal((await replace(body.snapshot, { fileId: 0 })).status, 400);
  assert.equal((await replace(body.snapshot, { fileId: 999_999 })).status, 409);
  assert.equal((await replace(body.snapshot, { targetKbps: 192 })).status, 400);
  assert.equal((await replace(body.snapshot, { targetKbps: 330 })).status, 400);
  assert.equal((await replace(body.snapshot, { sourceId: "ytdlp" })).status, 409);
  assert.equal((await replace(body.snapshot, { minimum: 160 })).status, 409);
  addFile("another.mp3", { format: "MP3", bitrate: 64_000 });
  assert.equal((await replace(body.snapshot)).status, 409);
  assert.equal(downloadTracker.getAll().length, 0);
});

test("skips changed files and unwatched tracks without creating downloads", async () => {
  await linkSongs();
  db.prepare(
    "UPDATE library_album_tracks SET monitored=0 WHERE track_id IN (SELECT id FROM library_tracks WHERE title=?)",
  ).run("128.mp3");
  const { body } = await list("");
  await writeFile(path.join(root, "256.m4a"), "changed");
  assert.deepEqual(await (await replace(body.snapshot)).json(), {
    total: 2,
    queued: 0,
    skipped: 2,
    alreadyQueued: 0,
  });
  assert.equal(downloadTracker.getAll().length, 0);
});

test("an upgrade cannot publish into linked or read-only destinations or move the original", async () => {
  const { commitDownloadedFile } = await import("../../backend/services/downloadUtils.ts");
  const { saveReadOnlyFolderPaths } = await import("../../backend/services/libraryFolders.ts");
  const original = path.join(root, "128.mp3");
  const source = path.join(root, "candidate.mp3");
  const archive = path.join(root, "read-only");
  const link = path.join(root, "alias");
  await mkdir(archive, { recursive: true });
  await symlink(archive, link, "junction");
  saveReadOnlyFolderPaths([archive]);
  await writeFile(source, "candidate");
  await writeFile(original, "original");
  const job = {
    upgradeTarget: {
      sourceId: "slskd",
      minimumKbps: 320,
      original: { path: original, size: 8, mtimeMs: 0 },
    },
  };
  for (const directory of [archive, link]) {
    await assert.rejects(
      commitDownloadedFile(source, path.join(directory, "nested", "candidate.mp3"), { job }),
      /safely place/,
    );
    await assert.rejects(access(path.join(directory, "nested")), { code: "ENOENT" });
  }
  await assert.rejects(commitDownloadedFile(original, source, { job }), /safely place/);
  assert.equal(await readFile(source, "utf8"), "candidate");
  assert.equal(await readFile(original, "utf8"), "original");
});
