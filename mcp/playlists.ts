import { setTimeout as delay } from "node:timers/promises";
import { isRecord } from "../lib/isRecord.ts";
import { asNumber, asRecords, asText, AurralError, request } from "./client.ts";
import {
  choice,
  day,
  namedSongs,
  requiredText,
  rowKeys,
  songIds,
  wholeNumber,
  type Input,
} from "./input.ts";
import { clock, joined, localDay } from "./library.ts";

const CHANGE_TIMEOUT_MS = 90_000;
const IDLE_CHECKS = 5;
const MAX_SONGS_PER_CHANGE = 1000;
const MAX_DOWNLOADS_PER_CHANGE = 50;

export const COVER_STYLES = { artist: "artist", simple: "simple" };

const playlistPath = (id: string) => `/playlists/static-playlists/${encodeURIComponent(id)}`;

type Playlist = {
  id: string;
  name: string;
  description: string;
  songs: number;
  updatedAt: number | null;
  flow: boolean;
};

async function loadPlaylists() {
  const status = await request("GET", "/playlists/status");
  if (!isRecord(status)) throw new AurralError("Aurral sent a playlist list this tool can't read.");
  const read = (value: unknown, flow: boolean): Playlist[] =>
    asRecords(value).map((entry) => ({
      id: asText(entry.id),
      name: asText(entry.name),
      description: asText(entry.description),
      songs: asNumber(flow ? entry.size : entry.trackCount) ?? 0,
      updatedAt: asNumber(entry.updatedAt),
      flow,
    }));
  const queue = isRecord(status.operationQueue) ? status.operationQueue : {};
  return {
    playlists: [...read(status.staticPlaylists, false), ...read(status.flows, true)],
    busy: queue.processing === true,
  };
}

async function findPlaylist(input: Input) {
  const wanted = requiredText(input, "playlist");
  const { playlists } = await loadPlaylists();
  const exact = playlists.find((playlist) => playlist.id === wanted);
  if (exact) return exact;
  const named = playlists.filter(
    (playlist) => playlist.name.toLowerCase() === wanted.toLowerCase(),
  );
  const [first] = named;
  if (!first) throw new AurralError(`There is no playlist "${wanted}". Use list_playlists.`);
  if (named.length > 1) {
    throw new AurralError(
      `More than one playlist is called "${wanted}". Use an ID: ${named.map(({ id }) => id).join(", ")}.`,
    );
  }
  return first;
}

async function findEditablePlaylist(input: Input) {
  const playlist = await findPlaylist(input);
  if (playlist.flow) {
    throw new AurralError(`"${playlist.name}" is a flow. Aurral fills it, so it can't be edited.`);
  }
  return playlist;
}

type Row = {
  rowId: string;
  key: string;
  songId: number | null;
  title: string;
  artist: string;
  album: string;
  durationMs: number | null;
  addedAt: number | null;
  status: string;
};

async function loadRows(playlistId: string): Promise<Row[]> {
  const rows = asRecords(
    await request("GET", `/playlists/jobs/${encodeURIComponent(playlistId)}`),
  ).map((row) => ({
    rowId: asText(row.id),
    songId: asNumber(row.libraryTrackId),
    title: asText(row.trackName),
    artist: asText(row.artistName),
    album: asText(row.albumName),
    durationMs: asNumber(row.durationMs),
    addedAt: asNumber(row.addedAt),
    status: asText(row.status),
  }));
  // A song ID is shorter and also works in the other tools, but only when it names a single row.
  const uses = new Map<number, number>();
  for (const { songId } of rows) if (songId) uses.set(songId, (uses.get(songId) ?? 0) + 1);
  return rows.map((row) => ({
    ...row,
    key: row.songId && uses.get(row.songId) === 1 ? String(row.songId) : row.rowId,
  }));
}

function resolveRows(rows: Row[], keys: string[]) {
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const byRowId = new Map(rows.map((row) => [row.rowId, row]));
  const found = keys.map((key) => byKey.get(key) ?? byRowId.get(key));
  const missing = keys.filter((_, index) => !found[index]);
  if (missing.length) {
    throw new AurralError(
      `Not in this playlist, so nothing was changed: ${missing.join(", ")}. Use get_playlist for the current IDs.`,
    );
  }
  return [...new Set(found.filter((row) => row !== undefined))];
}

/** Aurral queues playlist changes, so this checks until the change shows. */
async function waitFor<Result>(check: () => Promise<Result | null>) {
  const deadline = Date.now() + CHANGE_TIMEOUT_MS;
  for (let pause = 200; Date.now() < deadline; pause = Math.min(pause * 1.5, 2000)) {
    const result = await check();
    if (result !== null) return result;
    await delay(pause);
  }
  throw new AurralError(
    "Aurral accepted the change but hasn't finished it yet. Check with get_playlist in a minute. Do not send it again.",
  );
}

const loadRowsWhenCreated = (playlistId: string) =>
  waitFor(() =>
    loadRows(playlistId).catch((error: unknown) => {
      if (error instanceof AurralError && error.status === 404) return null;
      throw error;
    }),
  );

export async function listPlaylists() {
  const { playlists } = await loadPlaylists();
  if (!playlists.length) return "There are no playlists yet.";
  const lines = playlists.map((playlist) =>
    joined(
      playlist.name,
      playlist.flow ? "flow, filled by Aurral" : `${playlist.songs} songs`,
      playlist.description,
      `id ${playlist.id}`,
    ),
  );
  return `${playlists.length} playlists\n${lines.join("\n")}`;
}

const rowLine = (row: Row, position: number) =>
  `${position}. [${row.key}] ${joined(
    `${row.title} — ${row.artist}`,
    row.album,
    clock(row.durationMs),
    row.addedAt ? `added ${localDay(row.addedAt)}` : "",
    row.status === "done" ? "" : `no file (${row.status})`,
  )}`;

export async function getPlaylist(input: Input) {
  const playlist = await findPlaylist(input);
  const limit = wholeNumber(input, "limit", { min: 1, max: 1000, fallback: 200 });
  const offset = wholeNumber(input, "offset", { min: 0, max: 100_000, fallback: 0 });
  const from = day(input, "addedFrom", "start");
  const to = day(input, "addedTo", "end");
  const rows = await loadRows(playlist.id);
  const matching = rows
    .map((row, index) => ({ row, position: index + 1 }))
    .filter(({ row }) => from === null || (row.addedAt !== null && row.addedAt >= from))
    .filter(({ row }) => to === null || (row.addedAt !== null && row.addedAt <= to));
  const shown = matching.slice(offset, offset + limit);
  const end = offset + shown.length;
  const hours = rows.reduce((sum, row) => sum + (row.durationMs ?? 0), 0) / 3_600_000;
  const header = joined(
    playlist.name,
    `${rows.length} songs`,
    `${hours.toFixed(1)} hours`,
    playlist.description,
    `id ${playlist.id}`,
  );
  const range =
    shown.length === rows.length
      ? ""
      : `\nShowing ${shown.length ? offset + 1 : 0}-${end} of ${matching.length} matching songs.${end < matching.length ? ` Use offset ${end} for more.` : ""}`;
  return `${header}${range}\n${shown.map(({ row, position }) => rowLine(row, position)).join("\n")}`;
}

const pinned = (ids: number[]) => ids.map((libraryTrackId) => ({ libraryTrackId }));

function readChange(input: Input) {
  const ids = songIds(input, "songIds", MAX_SONGS_PER_CHANGE);
  const downloads = namedSongs(input, "downloadSongs", MAX_DOWNLOADS_PER_CHANGE);
  const tracks = [
    ...pinned(ids),
    ...downloads.map(({ artist, title, album }) => ({
      artistName: artist,
      trackName: title,
      albumName: album || null,
    })),
  ];
  return { ids, downloads, tracks };
}

function missingNote(ids: number[], rows: Row[]) {
  const present = new Set(rows.map((row) => row.songId));
  const missing = ids.filter((id) => !present.has(id));
  if (!missing.length) return "";
  return `Not added, because the song has no file or the same song is already there: ${missing.join(", ")}.`;
}

const downloadNote = (count: number) =>
  count ? `Aurral is looking for ${count} songs to download.` : "";

const sentences = (...parts: string[]) => parts.filter(Boolean).join(" ");

export async function createPlaylist(input: Input) {
  const name = requiredText(input, "name");
  const { ids, downloads, tracks } = readChange(input);
  const { playlists } = await loadPlaylists();
  const existing = playlists.find((playlist) => playlist.name.toLowerCase() === name.toLowerCase());
  if (existing) {
    throw new AurralError(
      `A playlist called "${existing.name}" already exists (id ${existing.id}). Use add_to_playlist, or choose another name.`,
    );
  }
  const answer = await request("POST", "/playlists/static-playlists", {
    body: {
      name,
      description: asText(input.description) || null,
      tracks,
      downloadMissing: downloads.length > 0,
    },
  });
  const id = isRecord(answer) ? asText(answer.playlistId) : "";
  if (!id) throw new AurralError("Aurral did not confirm the new playlist.");
  const rows = await loadRowsWhenCreated(id);
  return sentences(
    `Created "${name}" with ${rows.length} songs (id ${id}).`,
    missingNote(ids, rows),
    downloadNote(downloads.length),
  );
}

export async function addToPlaylist(input: Input) {
  const playlist = await findEditablePlaylist(input);
  const { ids, downloads, tracks } = readChange(input);
  if (!tracks.length) throw new AurralError('Add at least one song ID in "songIds".');
  const before = await loadRows(playlist.id);
  await request("POST", `${playlistPath(playlist.id)}/tracks`, { body: { tracks } });
  let idleChecks = 0;
  await waitFor(async () => {
    const { playlists, busy } = await loadPlaylists();
    const current = playlists.find(({ id }) => id === playlist.id);
    if (current?.updatedAt !== playlist.updatedAt) return true;
    // Aurral leaves the playlist alone when it can't add any of the songs, so an idle queue ends the wait.
    idleChecks = busy ? 0 : idleChecks + 1;
    return idleChecks < IDLE_CHECKS ? null : true;
  });
  const rows = await loadRows(playlist.id);
  return sentences(
    `Added ${rows.length - before.length} songs to "${playlist.name}". It now has ${rows.length}.`,
    missingNote(ids, rows),
    downloadNote(downloads.length),
  );
}

export async function removeFromPlaylist(input: Input) {
  const playlist = await findEditablePlaylist(input);
  const before = await loadRows(playlist.id);
  const rows = resolveRows(before, rowKeys(input, "songs"));
  const answer = await request("POST", `${playlistPath(playlist.id)}/track-removals`, {
    body: { jobIds: rows.map((row) => row.rowId) },
  });
  const operationId = isRecord(answer) ? asNumber(answer.operationId) : null;
  if (operationId === null) throw new AurralError("Aurral did not accept the removal.");
  const operation = await waitFor(async () => {
    const state = await request("GET", `${playlistPath(playlist.id)}/operations/${operationId}`);
    return isRecord(state) && ["completed", "failed"].includes(asText(state.state)) ? state : null;
  });
  const after = await loadRows(playlist.id);
  const failed = asText(operation.state) === "failed";
  return sentences(
    `Removed ${before.length - after.length} songs from "${playlist.name}". It now has ${after.length}. The song files stay in the library.`,
    failed ? `Aurral reported a problem: ${asText(operation.message) || "unknown"}.` : "",
  );
}

export async function reorderPlaylist(input: Input) {
  const playlist = await findEditablePlaylist(input);
  const rows = await loadRows(playlist.id);
  const first = resolveRows(rows, rowKeys(input, "songs"));
  const moved = new Set(first);
  const jobIds = [...first, ...rows.filter((row) => !moved.has(row))].map((row) => row.rowId);
  await request("PUT", `${playlistPath(playlist.id)}/track-order`, { body: { jobIds } });
  const after = await loadRows(playlist.id);
  if (after.some((row, index) => row.rowId !== jobIds[index])) {
    throw new AurralError("The playlist changed at the same time. Check it with get_playlist.");
  }
  return `Reordered "${playlist.name}". ${first.length} songs are in the order you gave${first.length < rows.length ? ", and the rest follow in their old order" : ""}.`;
}

export async function updatePlaylist(input: Input) {
  const playlist = await findEditablePlaylist(input);
  const name = asText(input.name);
  const describes = typeof input.description === "string";
  const description = asText(input.description);
  if (!name && !describes) throw new AurralError('Give a new "name" or "description".');
  await request("PUT", playlistPath(playlist.id), {
    body: { ...(name && { name }), ...(describes && { description }) },
  });
  return waitFor(async () => {
    const { playlists } = await loadPlaylists();
    const current = playlists.find(({ id }) => id === playlist.id);
    if (!current || (name && current.name !== name)) return null;
    if (describes && current.description !== description) return null;
    return `Updated the playlist. It is now "${current.name}"${current.description ? `: ${current.description}` : ""}.`;
  });
}

export async function deletePlaylist(input: Input) {
  const id = requiredText(input, "playlistId");
  const { playlists } = await loadPlaylists();
  const playlist = playlists.find((entry) => entry.id === id);
  if (!playlist) throw new AurralError(`There is no playlist with the ID "${id}".`);
  if (playlist.flow) throw new AurralError("Flows can only be deleted in Aurral.");
  if (playlist.name !== requiredText(input, "name")) {
    throw new AurralError(`That ID belongs to "${playlist.name}". Nothing was deleted.`);
  }
  await request("DELETE", playlistPath(id));
  await waitFor(async () => {
    const current = await loadPlaylists();
    return current.playlists.some((entry) => entry.id === id) ? null : true;
  });
  return `Deleted the playlist "${playlist.name}". Its ${playlist.songs} songs stay in the library.`;
}

export async function setPlaylistCover(input: Input) {
  const playlist = await findEditablePlaylist(input);
  const style = choice(input, "style", COVER_STYLES, "artist");
  const path = `/playlists/artwork/${encodeURIComponent(playlist.id)}`;
  const answer = await request("POST", `${path}/shuffle`, { body: { style } });
  const pick = isRecord(answer) ? answer.pick : null;
  await request("POST", `${path}/generate`, { body: { style, pick } });
  return `Made a new ${style} cover for "${playlist.name}".`;
}
