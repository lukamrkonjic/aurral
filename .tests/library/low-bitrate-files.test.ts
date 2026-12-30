import { afterAll, beforeEach, test } from "vite-plus/test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { signedInAs } from "../helpers/honoApp.ts";

const [isolatedState, { db }, { resolveDownloadRoot }, { default: filesRoute }] =
  await setupIsolatedBackend(
    "low-bitrate-files",
    () => import("../../backend/config/db-sqlite.ts"),
    () => import("../../backend/services/downloadPaths.ts"),
    () => import("../../backend/routes/library/handlers/files.ts"),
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
