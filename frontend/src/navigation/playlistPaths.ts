import { catalogIdentity } from "../../../lib/catalogIdentity.ts";
import type { StaticPlaylist } from "../utils/playlistStats";
import { browsePlaylistSource, type BrowseProvider } from "../../../lib/browsePlaylists.ts";

export const PLAYLISTS_PATH = "/library/playlists";
export const isPlaylistsPath = (pathname: string) => /^\/library\/playlists(\/|$)/.test(pathname);
export const playlistPath = (id: string | number) => `/library/playlists/${encodeURIComponent(id)}`;
/** The Playlists page, or one folder on it. `params` keeps the sorting someone chose there. */
export function folderHref(folder: string | null, params?: URLSearchParams) {
  const search = new URLSearchParams();
  for (const key of ["sort", "dir"]) {
    const value = params?.get(key);
    if (value) search.set(key, value);
  }
  if (folder !== null) search.set("folder", folder);
  return search.size > 0 ? `${PLAYLISTS_PATH}?${search}` : PLAYLISTS_PATH;
}
export const flowPath = (id: string | number) => `/flows/${encodeURIComponent(id)}`;
export const browsePlaylistPath = (provider: BrowseProvider, playlistId: string) =>
  `/discover/playlists/${provider}/${encodeURIComponent(playlistId)}`;

export function syncedPlaylistLookup(
  playlists: readonly StaticPlaylist[],
  userId: number | null | undefined,
) {
  const result = new Map<string, StaticPlaylist>();
  for (const playlist of playlists) {
    if (userId == null || playlist.ownerUserId !== userId) continue;
    const source = browsePlaylistSource(playlist.importSource);
    if (source) result.set(catalogIdentity({ kind: "playlist", ...source }), playlist);
  }
  return ({ provider, id }: { provider: BrowseProvider; id: string }) =>
    result.get(catalogIdentity({ kind: "playlist", provider, id }));
}
