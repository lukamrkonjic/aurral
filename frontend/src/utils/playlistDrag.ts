import type { AddTracks, LibraryMenuItem } from "../components/LibraryItemMenu";

export const PLAYLIST_DRAG_TYPE = "application/x-aurral-playlist-add";

type DragStart = {
  dataTransfer: { effectAllowed: string; setData: (type: string, data: string) => void };
};

type Dragged = { add: LibraryMenuItem | undefined; move: LibraryMenuItem | undefined };
let dragged: Dragged | null = null;

type Menu = { items?: readonly LibraryMenuItem[] | undefined } | null | undefined;

export function playlistDragProps(enabled: boolean, menu: Menu, fallback?: Menu) {
  const items = (enabled && (menu ?? fallback)?.items) || [];
  const add = items.find((entry) => entry.addToPlaylist && !entry.disabled);
  const move = items.find((entry) => entry.moveToPlaylist && !entry.disabled);
  if (!add && !move) return {};
  return {
    draggable: true,
    onDragStart: (event: DragStart) => {
      dragged = { add, move };
      event.dataTransfer.effectAllowed = move ? "copyMove" : "copy";
      event.dataTransfer.setData(PLAYLIST_DRAG_TYPE, "");
    },
    onDragEnd: () => {
      dragged = null;
    },
  };
}

/** Dropping adds the songs. Holding Shift moves them, when they come from a playlist you can edit. */
export function playlistDropFor(
  types: readonly string[],
  playlistId: string,
  addTracks?: AddTracks | null,
  wantsMove = false,
) {
  if (!types.includes(PLAYLIST_DRAG_TYPE) || !dragged) return null;
  const { add, move } = dragged;
  const target = { mode: "existing", playlistId } as const;
  const moves = Boolean(move && (wantsMove || !add));
  const item = moves ? move : add;
  if (!item || item.excludedPlaylistIds?.includes(playlistId)) return null;
  return {
    moves,
    drop: () => (moves ? item.moveToPlaylist?.(target) : item.addToPlaylist?.(target, addTracks)),
  };
}
