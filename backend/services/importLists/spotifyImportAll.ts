import { setTimeout as delay } from "node:timers/promises";
import { asAppError } from "../../../lib/errors.ts";
import { normalizeNameKey, reserveUniqueName } from "../../../lib/playlistNames.ts";
import { logger, safeLogDiagnostic } from "../logger.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";
import { hasImported } from "../playlists/importIdentity.ts";
import {
  SPOTIFY_AUTH_REQUIRED_CODE,
  SPOTIFY_INCOMPLETE_PLAYLIST_CODE,
  SPOTIFY_RENEW_TIMEOUT_CODE,
  spotifyClient,
} from "../spotify/spotifyClient.ts";
import { enqueueImportedPlaylist, requireImportList } from "./importPlaylist.ts";

const PROVIDER = "spotify-playlist";
const RETRY_WAITS_MS = [15_000, 60_000, 180_000];

type SpotifyPlaylist = Awaited<ReturnType<typeof spotifyClient.listPlaylists>>["playlists"][number];

type SpotifyImportAll = {
  state: "running" | "finished" | "stopped";
  total: number;
  done: number;
  imported: number;
  tracks: number;
  skipped: number;
  failed: { name: string; reason: string }[];
  current: string | null;
  message: string | null;
};

const runs = new Map<number, { status: SpotifyImportAll; stop: AbortController }>();

const statusOf = (error: unknown) => asAppError(error)?.statusCode ?? 0;

const needsReconnect = (error: unknown) =>
  [SPOTIFY_AUTH_REQUIRED_CODE, SPOTIFY_RENEW_TIMEOUT_CODE].includes(
    String(asAppError(error)?.code),
  );

const worthRetrying = (error: unknown) =>
  asAppError(error)?.code !== SPOTIFY_INCOMPLETE_PLAYLIST_CODE &&
  (statusOf(error) === 429 || statusOf(error) >= 500 || statusOf(error) === 0);

async function fetchPlaylist(userId: number, playlist: SpotifyPlaylist, signal: AbortSignal) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await requireImportList(PROVIDER).fetch({ userId, externalId: playlist.id });
    } catch (error) {
      const wait = RETRY_WAITS_MS[attempt];
      if (needsReconnect(error) || !worthRetrying(error) || wait === undefined) throw error;
      await delay(wait, undefined, { signal });
    }
  }
}

function failureReason(error: unknown) {
  if ([403, 404].includes(statusOf(error)))
    return "Spotify only shares playlists you own or collaborate on.";
  if (asAppError(error)?.code === SPOTIFY_INCOMPLETE_PLAYLIST_CODE)
    return "Spotify didn't return the whole playlist.";
  return `Spotify refused this playlist (${statusOf(error)}).`;
}

function stopReason(error: unknown) {
  if (needsReconnect(error)) return "Your Spotify connection expired. Connect Spotify again.";
  if (statusOf(error) === 429) return "Spotify asked Aurral to slow down. Try again later.";
  return "Spotify stopped answering. Try again later.";
}

async function importOne(
  userId: number,
  playlist: SpotifyPlaylist,
  status: SpotifyImportAll,
  names: Set<string>,
  { syncIntervalHours, signal }: { syncIntervalHours: number; signal: AbortSignal },
) {
  if (
    playlist.trackCount === 0 ||
    hasImported(userId, { provider: PROVIDER, externalId: playlist.id })
  ) {
    status.skipped += 1;
    return;
  }
  let fetched;
  try {
    fetched = await fetchPlaylist(userId, playlist, signal);
  } catch (error) {
    if (signal.aborted || needsReconnect(error) || worthRetrying(error)) throw error;
    status.failed.push({ name: playlist.name, reason: failureReason(error) });
    return;
  }
  signal.throwIfAborted();
  if (fetched.tracks.length === 0) {
    status.skipped += 1;
    return;
  }
  await enqueueImportedPlaylist({
    ownerUserId: userId,
    name: reserveUniqueName(names, playlist.name),
    sourceName: requireImportList(PROVIDER).label,
    provider: PROVIDER,
    externalId: playlist.id,
    externalName: playlist.name,
    tracks: fetched.tracks,
    sourceStats: fetched.stats,
    artworkUrl: fetched.artworkUrl,
    syncEnabled: syncIntervalHours > 0,
    syncIntervalHours,
    keepRemovedTracks: true,
  });
  status.imported += 1;
  status.tracks += fetched.tracks.length;
}

async function importAll(
  userId: number,
  playlists: SpotifyPlaylist[],
  status: SpotifyImportAll,
  options: { syncIntervalHours: number; signal: AbortSignal },
) {
  const names = new Set(
    flowPlaylistConfig
      .getStaticPlaylistsOwnedByUser(userId)
      .map(({ name }) => normalizeNameKey(name)),
  );
  try {
    for (const playlist of playlists) {
      options.signal.throwIfAborted();
      status.current = playlist.name;
      await importOne(userId, playlist, status, names, options);
      status.done += 1;
    }
    status.state = "finished";
  } catch (error) {
    status.state = "stopped";
    if (!options.signal.aborted) {
      status.message = stopReason(error);
      logger.warn("playlist-import", "Importing all Spotify playlists stopped early", {
        reason: safeLogDiagnostic(error),
      });
    }
  }
  status.current = null;
  const { imported, skipped, failed, total, done } = status;
  logger.info("playlist-import", "Importing all Spotify playlists ended", {
    total,
    done,
    imported,
    skipped,
    failed: failed.length,
  });
}

export const getSpotifyImportAll = (userId: number) => runs.get(userId)?.status ?? null;

export async function startSpotifyImportAll(
  userId: number,
  { syncIntervalHours }: { syncIntervalHours: number },
) {
  const { playlists } = await spotifyClient.listPlaylists(userId);
  const current = runs.get(userId);
  if (current?.status.state === "running") return current.status;
  const stop = new AbortController();
  const status: SpotifyImportAll = {
    state: "running",
    total: playlists.length,
    done: 0,
    imported: 0,
    tracks: 0,
    skipped: 0,
    failed: [],
    current: null,
    message: null,
  };
  runs.set(userId, { status, stop });
  void importAll(userId, playlists, status, { syncIntervalHours, signal: stop.signal });
  return status;
}

export function stopSpotifyImportAll(userId: number) {
  const run = runs.get(userId);
  run?.stop.abort();
  return run?.status ?? null;
}
