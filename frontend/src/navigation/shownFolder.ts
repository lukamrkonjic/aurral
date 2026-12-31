import { matchPath } from "react-router";
import type { SidebarFolder } from "../utils/sidebarFolders";
import { PLAYLISTS_PATH } from "./playlistPaths";

type Place = { pathname: string; search: string };

/** The folder whose page is on screen. */
export const shownFolder = ({ pathname, search }: Place) =>
  pathname === PLAYLISTS_PATH ? new URLSearchParams(search).get("folder") : null;

/** The folder whose page is on screen, or the one holding the playlist or Flow on screen. */
export function folderAround(folders: SidebarFolder[], place: Place) {
  const { pathname } = place;
  const id =
    matchPath(`${PLAYLISTS_PATH}/:id`, pathname)?.params.id ??
    matchPath("/flows/:id", pathname)?.params.id;
  if (id === undefined) return shownFolder(place);
  return folders.find((folder) => folder.ids.includes(id))?.name ?? null;
}
