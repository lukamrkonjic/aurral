import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { access, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import * as v from "valibot";
import { afterAll, beforeAll, test } from "vite-plus/test";
import { KEY_PLACEHOLDER } from "../../mcp/client.ts";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
  startServerProcess,
} from "../helpers/backendTestHarness.ts";
import { writeFlacFixture } from "../helpers/flacFixture.ts";
import { requireFixture } from "../playlists/fixtures.ts";

const [state, { db }, { dbOps, userOps }, { scanMusicRoot }, { recordPlayEvent }] =
  await setupIsolatedBackend(
    "mcp-server",
    () => import("../../backend/config/db-sqlite.ts"),
    () => import("../../backend/db/helpers/index.ts"),
    () => import("../../backend/services/libraryFileScanner.ts"),
    () => import("../../backend/services/playEventService.ts"),
  );

const API_KEY = "mcp-test-key";
const musicRoot = path.join(state.baseDir, "songs");
const settingsPath = path.join(state.baseDir, "mcp-settings.json");
const songPath = (title: string) => path.join(musicRoot, `${title}.flac`);

const SONGS = [
  { artist: "Đorđe Šljiva", title: "Čokolada", album: "Šećer", date: "2013", genre: "Pop" },
  {
    artist: "Đorđe Šljiva",
    title: "Moje More - Remastered 2011",
    album: "Šećer",
    date: "2013",
    genre: "Pop",
  },
  { artist: "Night Drive", title: "Highway", album: "Roads", date: "2020", genre: "Rock" },
  { artist: "Night Drive", title: "Highway (Live)", album: "Stage", date: "0000", genre: "Rock" },
  { artist: "Night Drive", title: "Sunset", album: "Roads", date: "2020", genre: "Rock" },
  { artist: "Gone Artist", title: "Gone Song", album: "Gone", date: "1999", genre: "Rock" },
];

const rpcAnswer = v.object({
  id: v.number(),
  result: v.optional(
    v.object({
      protocolVersion: v.optional(v.string()),
      serverInfo: v.optional(v.object({ name: v.string() })),
      tools: v.optional(v.array(v.looseObject({ name: v.string() }))),
      content: v.optional(v.array(v.object({ text: v.string() }))),
      isError: v.optional(v.boolean()),
    }),
    {},
  ),
  error: v.optional(v.object({ code: v.number() })),
});
type RpcAnswer = v.InferOutput<typeof rpcAnswer>;

let aurral: Awaited<ReturnType<typeof startServerProcess>>;
let mcp: ChildProcessWithoutNullStreams;
let goneId = 0;
let lastId = 0;
const waiting = new Map<number, (message: RpcAnswer) => void>();

function startMcp() {
  const { AURRAL_URL: _url, AURRAL_API_KEY: _key, ...env } = process.env;
  const child = spawn("node", ["mcp/server.ts"], {
    env: { ...env, AURRAL_MCP_SETTINGS: settingsPath },
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = v.parse(rpcAnswer, JSON.parse(line));
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  return child;
}

function rpc(method: string, params: object = {}) {
  lastId += 1;
  const id = lastId;
  const answer = new Promise<RpcAnswer>((resolve) => waiting.set(id, resolve));
  mcp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  return answer;
}

async function call(name: string, args: object = {}) {
  const { result } = await rpc("tools/call", { name, arguments: args });
  return { text: result.content?.[0]?.text ?? "", isError: result.isError === true };
}

async function ok(name: string, args: object = {}) {
  const { text, isError } = await call(name, args);
  assert.equal(isError, false, text);
  return text;
}

async function fails(name: string, args: object, message: RegExp) {
  const { text, isError } = await call(name, args);
  assert.equal(isError, true, text);
  assert.match(text, message);
}

const songId = (title: string) =>
  requireFixture(
    db
      .prepare<[string], { id: number }>("SELECT id FROM library_tracks WHERE title = ?")
      .get(title),
  ).id;

const titles = (text: string) =>
  [...text.matchAll(/^\d+\. \[[^\]]+\] (.+?) — /gm)].map(([, title]) => title);

const unfinishedJobs = () =>
  requireFixture(
    db
      .prepare<[], { count: number }>(
        "SELECT count(*) AS count FROM download_jobs WHERE status != 'done'",
      )
      .get(),
  ).count;

const saveSettings = (apiKey: string) =>
  writeFile(
    settingsPath,
    `\uFEFF${JSON.stringify({ url: `http://127.0.0.1:${aurral.port}/`, apiKey })}`,
  );

beforeAll(async () => {
  resetDatabase(db);
  dbOps.updateSettings({
    security: { localNetworkBypass: { enabled: false } },
    onboardingComplete: true,
  });
  const user = userOps.createUser("listener", "unused", "user", { accessPlaylists: true });
  assert.ok(user);
  assert.ok(userOps.setApiKey(user.id, API_KEY));
  for (const [index, { artist, title, album, date, genre }] of SONGS.entries()) {
    await writeFlacFixture(songPath(title), {
      artist,
      album_artist: artist,
      title,
      album,
      date,
      genre,
      track: index + 1,
    });
  }
  dbOps.setJSONSetting("readOnlyFolders", [musicRoot]);
  await scanMusicRoot({ rootPath: musicRoot, source: "readonly" });
  goneId = songId("Gone Song");
  await rm(songPath("Gone Song"));
  await scanMusicRoot({ rootPath: musicRoot, source: "readonly" });
  recordPlayEvent(user.id, {
    trackId: songId("Sunset"),
    title: "Sunset",
    artist: "Night Drive",
    album: "Roads",
    durationMs: 200,
    playedAt: Date.now(),
    source: "test",
  });
  // The real background workers apply the queued playlist changes.
  aurral = await startServerProcess({ extraEnv: { AURRAL_TEST_SERVER: "" } });
  await saveSettings(KEY_PLACEHOLDER);
  mcp = startMcp();
});

afterAll(async () => {
  mcp.kill();
  await aurral.stop();
  await cleanupIsolatedState(state);
});

test("explains a missing or wrong key and picks up a new one without a restart", async () => {
  await fails("list_playlists", {}, /Settings > Profile > Security & access/);
  await saveSettings("wrong-key");
  await fails("list_playlists", {}, /rejected the API key/);
  await saveSettings(API_KEY);
  assert.match(await ok("list_playlists"), /no playlists yet/);
});

test("answers the protocol calls an agent makes first", async () => {
  const { result } = await rpc("initialize", { protocolVersion: "2025-06-18" });
  assert.equal(result.protocolVersion, "2025-06-18");
  assert.equal(result.serverInfo?.name, "aurral");
  const { result: other } = await rpc("initialize", { protocolVersion: "1999" });
  assert.match(other.protocolVersion ?? "", /^20\d\d-/);
  const tools = (await rpc("tools/list")).result.tools ?? [];
  assert.ok(tools.length > 10);
  assert.ok(tools.every((tool) => !("run" in tool) && "inputSchema" in tool));
  assert.equal((await rpc("resources/list")).error?.code, -32601);
  await fails("no_such_tool", {}, /no tool called/);
});

test("searches the library and only lists songs with a file", async () => {
  const accents = await ok("search_library", { query: "djordje sljiva cokolada" });
  assert.match(accents, /No songs found/);
  const plain = await ok("search_library", { query: "dorde sljiva cokolada" });
  assert.match(plain, /Čokolada — Đorđe Šljiva · Šećer \(2013\) · 0:00 · Pop/);
  assert.match(await ok("search_library", {}), /^songs 1-5 of 5\./);
  assert.match(
    await ok("search_library", { limit: 2, offset: 1 }),
    /^songs 2-3 of 5\. Use offset 3 for more\./,
  );
  assert.match(await ok("search_library", { query: "gone" }), /No songs found/);
  assert.match(await ok("search_library", { genre: "Rock" }), /of 3\./);
  assert.match(await ok("search_library", { kind: "genres" }), /^Rock · 3 songs$/m);
  assert.match(await ok("search_library", { kind: "artists" }), /\] Night Drive/);
  const albums = await ok("search_library", { kind: "albums" });
  assert.match(albums, /\] Roads — Night Drive · 2020/);
  assert.match(albums, /\] Stage — Night Drive · 1 songs/);
  assert.match(await ok("search_library", { query: "live" }), /Night Drive · Stage · 0:00/);
  assert.match(await ok("search_library", { sort: "most_played" }), /^songs 1-1 of 1\.\n.*Sunset/);
  await fails("search_library", { limit: 501 }, /from 1 to 500/);
  await fails("search_library", { sort: "loudest" }, /must be one of/);
});

test("matches songs by artist and title, and says when it finds another version", async () => {
  const text = await ok("match_songs", {
    songs: [
      { artist: "Night Drive", title: "Highway" },
      { artist: "dorde sljiva", title: "moje more" },
      { artist: "Someone Else", title: "Highway" },
      { artist: "Gone Artist", title: "Gone Song" },
      { artist: "Night Drive feat. Guest", title: "Sunset (feat. Guest)" },
    ],
  });
  const [summary, exact, version, otherArtist, gone, featured] = text.split("\n");
  assert.equal(summary, "Found 3 of 5 songs.");
  assert.match(requireFixture(exact), new RegExp(`^\\[${songId("Highway")}\\] Highway — `));
  assert.doesNotMatch(requireFixture(exact), /another version/);
  assert.match(requireFixture(version), /Remastered 2011 — .*another version of: moje more/);
  assert.equal(otherArtist, "not in the library: Highway — Someone Else");
  assert.equal(gone, "not in the library: Gone Song — Gone Artist");
  assert.match(requireFixture(featured), new RegExp(`^\\[${songId("Sunset")}\\]`));
});

test("creates a playlist in the given order and never starts a download", async () => {
  const created = await ok("create_playlist", {
    name: "Road Trip",
    description: "For the car",
    songIds: [songId("Sunset"), songId("Čokolada"), goneId, songId("Highway")],
  });
  assert.match(created, /^Created "Road Trip" with 3 songs/);
  assert.match(created, new RegExp(`Not added.*: ${goneId}\\.`));
  const text = await ok("get_playlist", { playlist: "road trip" });
  assert.deepEqual(titles(text), ["Sunset", "Čokolada", "Highway"]);
  assert.doesNotMatch(text, /no file/);
  assert.match(text, /For the car/);
  assert.equal(unfinishedJobs(), 0);
  await fails("create_playlist", { name: "road trip" }, /already exists/);
  await fails("create_playlist", { name: "Bad", songIds: ["Sunset"] }, /needs song IDs/);
  await fails("create_playlist", { name: "Gone", songIds: [goneId] }, /tracks are/);
  assert.doesNotMatch(await ok("list_playlists"), /Gone|Bad/);
});

test("filters a playlist by the day songs were added", async () => {
  const today = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  const day = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
  const playlist = "Road Trip";
  assert.equal(titles(await ok("get_playlist", { playlist, addedFrom: "2015-01-01" })).length, 3);
  assert.equal(titles(await ok("get_playlist", { playlist, addedFrom: day })).length, 3);
  assert.equal(titles(await ok("get_playlist", { playlist, addedTo: "2015-12-31" })).length, 0);
  await fails("get_playlist", { playlist, addedFrom: "last week" }, /must be a date/);
  await fails("get_playlist", { playlist: "Nope" }, /no playlist "Nope"/);
});

test("adds, reorders and removes songs and keeps their files", async () => {
  const playlist = "Road Trip";
  const added = await ok("add_to_playlist", {
    playlist,
    songIds: [songId("Highway"), goneId, songId("Highway (Live)")],
  });
  assert.match(added, /^Added 1 songs to "Road Trip"\. It now has 4\./);
  assert.match(added, new RegExp(`Not added.*: ${goneId}\\.`));
  assert.equal(unfinishedJobs(), 0);

  await ok("reorder_playlist", { playlist, songs: [songId("Highway (Live)"), songId("Highway")] });
  assert.deepEqual(titles(await ok("get_playlist", { playlist })), [
    "Highway (Live)",
    "Highway",
    "Sunset",
    "Čokolada",
  ]);

  await fails("remove_from_playlist", { playlist, songs: [songId("Sunset"), 999] }, /999/);
  assert.match(
    await ok("remove_from_playlist", { playlist, songs: [String(songId("Sunset"))] }),
    /^Removed 1 songs .* now has 3\./,
  );
  assert.deepEqual(titles(await ok("get_playlist", { playlist })), [
    "Highway (Live)",
    "Highway",
    "Čokolada",
  ]);
  await access(songPath("Sunset"));
  assert.match(await ok("search_library", { query: "sunset" }), /of 1\./);
});

test("skips a song that is already there and still finishes", async () => {
  const text = await ok("add_to_playlist", {
    playlist: "Road Trip",
    songIds: [goneId, songId("Highway")],
  });
  assert.match(text, /^Added 0 songs/);
  assert.match(text, new RegExp(`Not added.*: ${goneId}\\.`));
});

test("renames, describes and draws a cover for a playlist", async () => {
  assert.match(
    await ok("update_playlist", { playlist: "Road Trip", name: "Long Drive", description: "" }),
    /It is now "Long Drive"\.$/,
  );
  assert.match(await ok("list_playlists"), /^Long Drive · 3 songs · id /m);
  await fails("update_playlist", { playlist: "Long Drive" }, /Give a new/);
  assert.match(
    await ok("set_playlist_cover", { playlist: "Long Drive", style: "simple" }),
    /new simple cover/,
  );
});

test("deletes only the playlist whose ID and name both match", async () => {
  const [, playlistId = ""] = /Long Drive .* id (\S+)/.exec(await ok("list_playlists")) ?? [];
  await fails("delete_playlist", { playlistId, name: "Another" }, /Nothing was deleted/);
  await fails("delete_playlist", { playlistId: "Long Drive", name: "Long Drive" }, /no playlist/);
  assert.match(await ok("delete_playlist", { playlistId, name: "Long Drive" }), /stay in the lib/);
  assert.match(await ok("list_playlists"), /no playlists yet/);
  await access(songPath("Highway"));
});

test("likes and unlikes songs", async () => {
  const ids = [songId("Highway"), songId("Čokolada")];
  assert.match(await ok("set_liked", { songIds: ids, liked: true }), /^Liked 2 songs/);
  assert.match(await ok("set_liked", { songIds: ids, liked: true }), /^Liked 0 .* 2 already were/);
  assert.match(await ok("search_library", { sort: "liked" }), /of 2\./);
  assert.match(
    await ok("set_liked", { songIds: [songId("Highway"), 999_999], liked: false }),
    /^Unliked 1 songs .* not in the library: 999999/,
  );
  const liked = await ok("search_library", { liked: true });
  assert.match(liked, /of 1\.\n.*Čokolada.* · liked$/);
  await fails("set_liked", { songIds: ids }, /true or false/);
});

test("lists plays with the newest first", async () => {
  assert.match(
    await ok("listening_history"),
    /^1 plays, newest first\.\n\d{4}-\d\d-\d\d \d\d:\d\d Sunset — Night Drive · Roads$/,
  );
});

test("queues a download only for songs named in downloadSongs", async () => {
  const text = await ok("create_playlist", {
    name: "Wanted",
    songIds: [songId("Sunset")],
    downloadSongs: [{ artist: "New Artist", title: "New Song" }],
  });
  assert.match(text, /with 2 songs .* looking for 1 songs to download/);
  const jobs = db.prepare<[], { track_name: string }>("SELECT track_name FROM download_jobs").all();
  assert.deepEqual(jobs, [{ track_name: "New Song" }]);
  assert.match(
    await ok("get_playlist", { playlist: "Wanted" }),
    /2\. \[[^\]]+\] New Song — New Artist · .*no file/,
  );
  await fails("add_to_playlist", { playlist: "Wanted", downloadSongs: [{ title: "X" }] }, /artist/);
});

test("says when Aurral can't be reached and never shows the key", async () => {
  await writeFile(settingsPath, JSON.stringify({ url: "http://127.0.0.1:1", apiKey: API_KEY }));
  const { text, isError } = await call("list_playlists");
  assert.equal(isError, true);
  assert.match(text, /Could not reach Aurral/);
  assert.ok(!text.includes(API_KEY));
  await writeFile(settingsPath, "{ url: nope");
  await fails("list_playlists", {}, /not valid JSON/);
  await writeFile(settingsPath, JSON.stringify({ url: "nas", apiKey: API_KEY }));
  await fails("list_playlists", {}, /Set "url"/);
});
