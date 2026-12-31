import assert from "node:assert/strict";
import { afterAll, beforeEach, test, vi } from "vite-plus/test";
import { signedInAs } from "../helpers/honoApp.ts";
import { seedPlaylistOwner, testUser } from "../helpers/userFixtures.ts";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { api },
  { spotifyConnectionStore },
  { spotifyClient },
  { playlistOperationQueue },
] = await setupIsolatedBackend(
  "spotify-import-all",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/routes/api.ts"),
  () => import("../../backend/services/spotify/spotifyConnectionStore.ts"),
  () => import("../../backend/services/spotify/spotifyClient.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
);

type Reply = { status?: number; body: unknown };
const song = (name: string) => ({
  item: { type: "track", name, artists: [{ name: "Artist" }], album: { name: "Album" } },
});
const page = (items: unknown[]): Reply => ({
  body: { items, next: null, total: items.length, offset: 0 },
});

function stubSpotify(replies: Record<string, Reply>) {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (input: URL | string) => {
    const { pathname } = new URL(input);
    const path = pathname.replace("/v1", "");
    asked.push(path);
    const { status = 200, body } = replies[path] ?? { body: {} };
    return new Response(JSON.stringify(body), { status });
  });
  return asked;
}

const playlists = (...entries: [id: string, name: string, total: number][]) =>
  page(entries.map(([id, name, total]) => ({ id, name, items: { total } })));

function connected() {
  seedPlaylistOwner(db, 1);
  spotifyConnectionStore.saveConnection(1, {
    accessToken: "access",
    refreshToken: "refresh",
    expiresAt: Date.now() + 60 * 60 * 1000,
    scope: "user-library-read",
  });
  const app = signedInAs(testUser(1, { role: "admin" })).route("/", api);
  const url = "/playlists/import/spotify/all";
  const read = async () => (await (await app.request(url)).json()).run;
  return {
    read,
    start: (body = {}) =>
      app.request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    stop: () => app.request(url, { method: "DELETE" }),
    ended: async () => {
      await vi.waitFor(async () => assert.notEqual((await read()).state, "running"));
      return read();
    },
  };
}

const queued = () =>
  playlistOperationQueue.list().map(({ payload }) => ({
    name: payload?.name,
    synced: payload?.importSource != null,
  }));

beforeEach(() => {
  resetDatabase(db);
  spotifyClient.clearPlaylistTrackCache();
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await cleanupIsolatedState(isolatedState);
});

test("importing all queues each playlist once and reports the ones Spotify refuses", async () => {
  stubSpotify({
    "/me/tracks": page([song("Liked")]),
    "/me/playlists": playlists(
      ["a", "Mix", 1],
      ["b", "mix", 1],
      ["c", "Private", 9],
      ["d", "Empty", 0],
    ),
    "/playlists/a/items": page([song("One")]),
    "/playlists/b/items": page([song("Two")]),
    "/playlists/c/items": { status: 403, body: {} },
  });
  const importer = connected();

  assert.equal((await importer.start()).status, 200);
  const first = await importer.ended();
  assert.equal(first.state, "finished");
  assert.deepEqual([first.total, first.done, first.imported, first.skipped], [5, 5, 3, 1]);
  assert.deepEqual(
    first.failed.map(({ name }: { name: string }) => name),
    ["Private"],
  );
  assert.deepEqual(queued(), [
    { name: "Liked Songs", synced: false },
    { name: "mix", synced: false },
    { name: "Mix 2", synced: false },
  ]);

  await importer.start();
  const second = await importer.ended();
  assert.deepEqual([second.imported, second.skipped, queued().length], [0, 4, 3]);
});

test("an expired connection stops the import and says to reconnect", async () => {
  stubSpotify({
    "/me/tracks": page([]),
    "/me/playlists": playlists(["a", "First", 1], ["b", "Second", 1]),
    "/playlists/a/items": { status: 401, body: {} },
    "/renew": { status: 400, body: { error: "invalid_grant" } },
  });
  const importer = connected();
  await importer.start({ syncIntervalHours: 24 });
  const run = await importer.ended();
  assert.equal(run.state, "stopped");
  assert.match(run.message, /Connect Spotify again/);
  assert.deepEqual(queued(), []);
});

test("a slow-down from Spotify makes the import wait, and stopping ends the wait", async () => {
  const asked = stubSpotify({
    "/me/tracks": page([]),
    "/me/playlists": playlists(["a", "First", 1]),
    "/playlists/a/items": { status: 429, body: {} },
  });
  const importer = connected();
  await importer.start({ syncIntervalHours: 24 });
  await vi.waitFor(() => assert.ok(asked.includes("/playlists/a/items")));
  assert.equal((await importer.read()).state, "running");
  await importer.stop();
  const run = await importer.ended();
  assert.deepEqual([run.state, run.message, run.failed], ["stopped", null, []]);
});
