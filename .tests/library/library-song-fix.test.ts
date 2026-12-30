import "../helpers/unpacedMetadata.ts";
import { afterAll, beforeEach, describe, test, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, mkdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  cleanupIsolatedState,
  createMockHttpServer,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import { json, stubFetch } from "../helpers/stubFetch.ts";

vi.mock("../../backend/services/metadataProviderBudget.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../backend/services/metadataProviderBudget.ts")>()),
  reserveMetadataProviderRequest: () => 0,
}));

const execFileAsync = promisify(execFile);

const [
  isolatedState,
  { db },
  { dbOps },
  { scanMusicRoot },
  operations,
  { getLibraryFileOperation },
  { resolveDownloadRoot },
  { clearMetadataProviderCaches },
  { readAudioTagsForPlanning, AUDIO_TAG_FIELDS },
  { default: filesRoute },
] = await setupIsolatedBackend(
  "library-song-fix",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/libraryFileScanner.ts"),
  () => import("../../backend/services/libraryFiles/operations.ts"),
  () => import("../../backend/services/libraryFiles/operationStore.ts"),
  () => import("../../backend/services/downloadPaths.ts"),
  () => import("../../backend/services/providers/metadataProvider.ts"),
  () => import("../../backend/services/audioTags.ts"),
  () => import("../../backend/routes/library/handlers/files.ts"),
);

const root = resolveDownloadRoot();
const uuid = (tail: string) => `6f6f6f6f-0000-4000-8000-${tail.padStart(12, "0")}`;
const artist = { id: uuid("aa"), name: "Real Artist" };
const firstSong = uuid("1");
const secondSong = uuid("2");
const studio = uuid("a1");
const hits = uuid("a2");

const release = (id: string, tracks: [string, string][]) => ({
  id,
  status: "Official",
  tracks: tracks.map(([recordingId, title], index) => ({
    id: `${id}-${index}`,
    recordingId,
    title,
    artistId: artist.id,
    durationMs: 5000,
    trackPosition: index + 1,
    mediumNumber: 1,
  })),
});
const albums = [
  {
    id: studio,
    title: "Real Album",
    artistId: artist.id,
    artists: [artist],
    type: "Album",
    releaseDate: "1999-03-01",
    genres: ["dream pop"],
    releases: [
      release(uuid("b1"), [
        [firstSong, "First Song"],
        [secondSong, "Second Song"],
      ]),
    ],
  },
  {
    id: hits,
    title: "Greatest Hits",
    artistId: artist.id,
    artists: [artist],
    type: "Album",
    secondaryTypes: ["Compilation"],
    releaseDate: "1995-01-01",
    genres: [],
    releases: [release(uuid("b2"), [[firstSong, "First Song"]])],
  },
];
const metadataServer = await createMockHttpServer((request, response) => {
  const album = albums.find((entry) => request.url?.startsWith(`/v1/album/${entry.id}`));
  response.setHeader("content-type", "application/json");
  if (!album) response.writeHead(404);
  response.end(JSON.stringify(album ?? { error: "not found" }));
});

const heard = (recordingId: string, title: string, seconds: number, score = 0.97) => ({
  score,
  id: uuid(`f${seconds}`),
  recordings: [
    {
      id: recordingId,
      title,
      duration: seconds,
      artists: [artist],
      releasegroups: [
        { id: hits, title: "Greatest Hits", type: "Album", secondarytypes: ["Compilation"] },
        { id: studio, title: "Real Album", type: "Album" },
      ],
    },
  ],
});
// AcoustID is asked about a sound and its length, so lengths name the songs.
const FIRST = 5;
const SECOND = 6;
const UNKNOWN = 7;
const sounds: Record<number, unknown[]> = {
  [FIRST]: [heard(firstSong, "First Song", FIRST)],
  [SECOND]: [heard(secondSong, "Second Song", SECOND)],
  [UNKNOWN]: [],
};
let refusal: { code: number; message: string } | null = null;
let lookups: { headers: Headers; body: URLSearchParams }[] = [];

let tone = 300;
async function makeSong(
  filePath: string,
  seconds: number,
  tags: Record<string, string>,
  codec: string[] = [],
) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await execFileAsync("ffmpeg", [
    ...["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-f", "lavfi"],
    ...["-i", `sine=frequency=${(tone += 11)}:duration=${seconds}`, ...codec],
    ...Object.entries(tags).flatMap(([key, value]) => ["-metadata", `${key}=${value}`]),
    filePath,
  ]);
  return filePath;
}

const single = (name: string, seconds: number, tags: Record<string, string>) =>
  makeSong(path.join(root, "Various", "Singles", name), seconds, {
    album: "Singles",
    album_artist: "Various",
    ...tags,
  });

const exists = (filePath: string) =>
  stat(filePath).then(
    () => true,
    () => false,
  );
const readTags = async (filePath: string) => {
  const tags = await readAudioTagsForPlanning(filePath);
  return Object.fromEntries(AUDIO_TAG_FIELDS.map((field) => [field, tags[field]]));
};
const albumOf = (filePath: string) =>
  db
    .prepare<[string], { id: number; title: string; track: number }>(
      `SELECT album.id, album.title, media.track_id AS track FROM library_media_files AS media
       JOIN library_albums AS album ON album.id = media.album_id
       WHERE media.path = ? AND media.available = 1`,
    )
    .get(filePath);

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

async function check(scope: "unidentified" | "all" = "unidentified") {
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const started = await operations.startSongFix(scope);
  assert.ok(started);
  return settle(started.id);
}

const itemsOf = (operation: Awaited<ReturnType<typeof settle>>) =>
  operations.describeLibraryFileOperationItems(operation, {});
const itemFor = (operation: Awaited<ReturnType<typeof settle>>, name: string) => {
  const item = itemsOf(operation).find((entry) => entry.source.endsWith(name));
  assert.ok(item, `${name} is not in the list`);
  return item;
};

const admin = signedInAs({ id: 1, username: "admin", role: "admin", permissions: {} });
admin.route("/", filesRoute);
const call = async (url: string, body?: unknown) => {
  const response = await admin.request(`/library${url}`, {
    ...(body !== undefined && {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  });
  return { status: response.status, body: await response.json() };
};

const originalSettings = dbOps.getSettings();

beforeEach(async (t) => {
  vi.stubEnv("ACOUSTID_API_KEY", "app-key");
  vi.stubEnv("ACOUSTID_USER_KEY", "user-key");
  refusal = null;
  lookups = [];
  const realFetch = globalThis.fetch;
  stubFetch(t, (url, init) => {
    if (url.hostname === "musicbrainz.org") return json({}, 404);
    if (url.hostname !== "api.acoustid.org") return realFetch(url, init);
    const body = new URLSearchParams(String(init?.body));
    lookups.push({ headers: new Headers(init?.headers), body });
    if (refusal) return json({ status: "error", error: refusal }, 400);
    return json({ status: "ok", results: sounds[Number(body.get("duration"))] ?? [] });
  });
  await rm(root, { recursive: true, force: true });
  resetDatabase(db);
  clearMetadataProviderCaches();
  dbOps.updateSettings({
    ...originalSettings,
    integrations: {
      ...originalSettings.integrations,
      metadata: { ...originalSettings.integrations?.metadata, baseUrl: metadataServer.url },
    },
  });
});

afterAll(async () => {
  vi.unstubAllEnvs();
  dbOps.updateSettings(originalSettings);
  await metadataServer.close();
  await cleanupIsolatedState(isolatedState);
});

test("a check lists sure and uncertain fixes apart and changes no file", async () => {
  const sure = await single("a.flac", FIRST, { title: "FIRST SONG ~", artist: "Real Artist" });
  const wrong = await single("b.flac", SECOND, { title: "Other Name", artist: "Someone" });
  const unknown = await single("c.flac", UNKNOWN, { title: "Home Demo", artist: "Me" });
  const before = await Promise.all([sure, wrong, unknown].map((file) => readFile(file)));

  const operation = await check();

  assert.equal(operation.status, "review");
  const proposed = itemFor(operation, "a.flac");
  assert.equal(proposed.status, "proposed");
  assert.equal(proposed.approved, true);
  assert.equal(proposed.target, path.join("Real Artist", "Real Album", "01 - First Song.flac"));
  assert.deepEqual(
    proposed.changes?.find(({ field }) => field === "Title"),
    { field: "Title", before: "FIRST SONG ~", after: "First Song" },
  );
  const uncertain = itemFor(operation, "b.flac");
  assert.equal(uncertain.status, "uncertain");
  assert.equal(uncertain.approved, false);
  assert.match(uncertain.reason ?? "", /“Other Name”.*“Second Song” by Real Artist/u);
  assert.equal(itemFor(operation, "c.flac").status, "unmatched");
  const after = await Promise.all([sure, wrong, unknown].map((file) => readFile(file)));
  assert.ok(after.every((bytes, index) => before[index]?.equals(bytes)));
  assert.equal(lookups[0]?.headers.get("acoustid-app-key"), "app-key");
  assert.equal(lookups[0]?.headers.get("acoustid-user-key"), "user-key");
  assert.ok(lookups[0]?.body.get("fingerprint")?.startsWith("AQ"));
});

test("a folder name is no album, and a wrong album tag still needs a look", async () => {
  const tags = { artist: "Real Artist" };
  const folder = path.join(root, "Real Artist", "Party Mix 7");
  await makeSong(path.join(folder, "a.flac"), FIRST, { ...tags, title: "First Song" });
  await makeSong(path.join(folder, "b.flac"), SECOND, {
    ...tags,
    title: "Second Song",
    album: "Party Mix 7",
  });
  const operation = await check();
  assert.equal(itemFor(operation, "a.flac").status, "proposed");
  const mix = itemFor(operation, "b.flac");
  assert.equal(mix.status, "uncertain");
  assert.match(mix.reason ?? "", /does not list this song on “Party Mix 7”/u);
});

test("only approved songs change, and the album a song leaves keeps its other songs", async () => {
  const sure = await single("a.flac", FIRST, { title: "First Song", artist: "Real Artist" });
  const wrong = await single("b.flac", SECOND, { title: "Other Name", artist: "Someone" });
  const other = await single("c.flac", UNKNOWN, { title: "Home Demo", artist: "Me" });
  const operation = await check();
  const singles = albumOf(other);

  await operations.applyApprovedItems(operation.id);
  const finished = await settle(operation.id);

  assert.equal(finished.status, "complete");
  assert.equal(itemFor(finished, "a.flac").status, "done");
  assert.equal(itemFor(finished, "b.flac").status, "kept");
  const target = path.join(root, "Real Artist", "Real Album", "01 - First Song.flac");
  assert.equal(await exists(sure), false);
  const tags = await readTags(target);
  assert.equal(tags.album, "Real Album");
  assert.equal(tags.albumArtist, "Real Artist");
  assert.equal(tags.recordingMbid, firstSong);
  assert.equal(tags.releaseGroupMbid, studio);
  assert.equal(albumOf(target)?.title, "Real Album");
  assert.deepEqual(albumOf(other), singles);
  assert.equal(albumOf(wrong)?.id, singles?.id);
});

describe("undo puts back tags, names, and the Library's own rows", () => {
  for (const [extension, codec] of [
    ["flac", []],
    ["mp3", ["-c:a", "libmp3lame", "-b:a", "128k"]],
    ["m4a", ["-c:a", "aac"]],
  ] as const) {
    test(extension, async () => {
      const file = await makeSong(
        path.join(root, "Various", "Singles", `x.${extension}`),
        FIRST,
        {
          title: "FIRST SONG",
          artist: "real artist",
          album: "Singles",
          album_artist: "Various",
          date: "2004-06-07",
          genre: "My Genre",
          track: "9",
        },
        [...codec],
      );
      await single("other.flac", UNKNOWN, { title: "Home Demo", artist: "Me" });
      const operation = await check();
      const before = await readTags(file);
      const row = albumOf(file);
      await operations.applyApprovedItems(operation.id);
      const applied = await settle(operation.id);
      const fixed = path.join(root, "Real Artist", "Real Album", `01 - First Song.${extension}`);
      assert.equal(itemFor(applied, `x.${extension}`).status, "done");
      const after = await readTags(fixed);
      assert.equal(after.title, "First Song");
      assert.equal(after.album, "Real Album");
      assert.deepEqual(after.genres, ["My Genre"]);
      assert.equal(String(after.year), "1999");

      await operations.undoItems(operation.id);
      const undone = await settle(operation.id);

      assert.equal(itemFor(undone, `x.${extension}`).status, "undone");
      assert.equal(await exists(fixed), false);
      assert.deepEqual(await readTags(file), before);
      assert.equal(albumOf(file)?.id, row?.id);
    });
  }
});

test("a file that changed after the check or after the fix is left alone", async () => {
  const changed = await single("a.flac", FIRST, { title: "First Song", artist: "Real Artist" });
  const edited = await single("b.flac", SECOND, { title: "Second Song", artist: "Real Artist" });
  const operation = await check();
  await appendFile(changed, "x");
  await operations.applyApprovedItems(operation.id);
  const applied = await settle(operation.id);
  assert.equal(itemFor(applied, "a.flac").status, "skipped");
  assert.match(itemFor(applied, "a.flac").reason ?? "", /Check your songs again/u);
  assert.equal(await exists(changed), true);

  const fixed = path.join(root, "Real Artist", "Real Album", "02 - Second Song.flac");
  await appendFile(fixed, "x");
  await operations.undoItems(operation.id);
  const undone = await settle(operation.id);
  assert.equal(itemFor(undone, "b.flac").status, "skipped");
  assert.equal(await exists(fixed), true);
  assert.equal(await exists(edited), false);
});

test("a second copy of a song gets its tags and keeps its name", async () => {
  const tags = { title: "First Song", artist: "Real Artist" };
  await single("a.flac", FIRST, tags);
  const copy = await single("b.flac", FIRST, tags);
  const operation = await check();
  const item = itemFor(operation, "b.flac");
  assert.equal(item.target, null);
  assert.match(item.reason ?? "", /already taken/u);

  await operations.applyApprovedItems(operation.id);
  await settle(operation.id);
  assert.equal((await readTags(copy)).album, "Real Album");
});

test("a song already right is not listed, and a new check reads only unidentified songs", async () => {
  await single("a.flac", FIRST, { title: "First Song", artist: "Real Artist" });
  const first = await check();
  await operations.applyApprovedItems(first.id);
  await settle(first.id);
  lookups = [];

  const unidentified = await check();
  assert.equal(lookups.length, 0);
  assert.equal(unidentified.status, "complete");
  const all = await check("all");
  assert.equal(lookups.length, 1);
  assert.deepEqual(itemsOf(all), []);
  assert.equal(all.summary.unchanged, 1);
});

test("a refused key ends the check and says why", async () => {
  await single("a.flac", FIRST, { title: "First Song", artist: "Real Artist" });
  refusal = { code: 4, message: "invalid API key" };
  const operation = await check();
  assert.equal(operation.status, "complete");
  assert.equal(operation.summary.stopped, "AcoustID did not accept the application key.");
  assert.deepEqual(itemsOf(operation), []);
});

test("the list can be reviewed, applied, and undone over the API without blocking Clean up", async () => {
  await single("a.flac", FIRST, { title: "First Song", artist: "Real Artist" });
  await single("b.flac", SECOND, { title: "Other Name", artist: "Someone" });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const start = await call("/files/fix", {});
  assert.equal(start.status, 202);
  const { id } = start.body.operation;
  assert.equal((await call(`/files/operations/${id}/apply`, {})).status, 409);
  await settle(id);

  const overview = await call("/files/fix");
  assert.equal(overview.body.operation.status, "review");
  assert.deepEqual(overview.body.operation.approved, { proposed: 1 });
  assert.deepEqual(overview.body.songs, { all: 2, unidentified: 2 });
  assert.equal(JSON.stringify(overview.body).includes("app-key"), false);
  assert.equal((await call("/files")).body.operation, null);

  const uncertain = await call(`/files/operations/${id}/items?status=uncertain`);
  const [item] = uncertain.body.items;
  const approved = await call(`/files/operations/${id}/approval`, {
    status: "uncertain",
    positions: [item.position],
    approved: true,
  });
  assert.deepEqual(approved.body.operation.approved, { proposed: 1, uncertain: 1 });
  await call(`/files/operations/${id}/approval`, { status: "proposed", approved: false });

  const cleanup = await operations.startCleanup();
  assert.ok(cleanup);
  assert.equal((await call(`/files/operations/${id}/apply`, {})).status, 409);
  operations.cancelLibraryFileOperation(cleanup.id);
  await settle(cleanup.id);

  assert.equal((await call(`/files/operations/${id}/apply`, {})).status, 200);
  const finished = await settle(id);
  assert.equal(itemFor(finished, "b.flac").status, "done");
  assert.equal(itemFor(finished, "a.flac").status, "kept");
  assert.equal((await call(`/files/operations/${id}/undo`, {})).status, 200);
  assert.equal(itemFor(await settle(id), "b.flac").status, "undone");
});

test("fixes can still be undone after a newer check", async () => {
  await single("a.flac", FIRST, { title: "First Song", artist: "Real Artist" });
  const first = await check();
  await operations.applyApprovedItems(first.id);
  await settle(first.id);
  assert.equal((await call("/files/fix")).body.earlier, null);
  await check("all");
  const { body } = await call("/files/fix");
  assert.equal(body.operation.counts.done, undefined);
  assert.equal(body.earlier.id, first.id);
  assert.equal(body.earlier.counts.done, 1);
});

test("an automatic check fixes new songs it is sure of and leaves the rest for you", async () => {
  const sure = await single("a.flac", FIRST, { title: "First Song", artist: "Real Artist" });
  const doubtful = await single("b.flac", SECOND, { title: "Other Name", artist: "Someone" });
  const listed = await check();
  assert.equal(itemFor(listed, "a.flac").status, "proposed");

  const waiting = await operations.startAutomaticCheck("fix", Date.now() + 60_000);
  assert.ok(waiting);
  const quiet = await settle(waiting.id);
  assert.equal(quiet.status, "review");
  assert.equal(itemFor(quiet, "a.flac").status, "proposed");
  assert.equal(await exists(sure), true);

  lookups = [];
  const started = await operations.startAutomaticCheck("fix", null);
  assert.ok(started);
  const automatic = await settle(started.id);
  assert.equal(lookups.length, 2);
  assert.equal(itemFor(automatic, "a.flac").status, "done");
  assert.equal(itemFor(automatic, "b.flac").status, "uncertain");
  assert.equal(itemsOf(automatic).length, 2);
  assert.equal(automatic.status, "review");
  assert.equal(await exists(sure), false);
  assert.equal(await exists(doubtful), true);

  assert.equal((await call(`/files/operations/${automatic.id}/undo`, {})).status, 200);
  await settle(automatic.id);
  assert.equal(await exists(sure), true);
});

test("a check that is stopped keeps what it found", async () => {
  await single("a.flac", FIRST, { title: "First Song", artist: "Real Artist" });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const started = await operations.startSongFix("all");
  assert.ok(started);
  operations.cancelLibraryFileOperation(started.id);
  const operation = await settle(started.id);
  assert.equal(operation.status, "complete");
  assert.equal(operation.summary.stopped, "You stopped the check.");
});
