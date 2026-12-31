import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  PLAYLIST_DRAG_TYPE,
  playlistDragProps,
  playlistDropFor,
} from "../../frontend/src/utils/playlistDrag.ts";

const start = { dataTransfer: { effectAllowed: "", setData: () => {} } };

test("a dropped item adds to the playlist it lands on, until the drag ends", () => {
  const added: string[] = [];
  const drag = playlistDragProps(true, {
    items: [
      {
        id: "add-to-playlist",
        label: "Add to playlist",
        addToPlaylist: ({ playlistId }) => added.push(playlistId),
        excludedPlaylistIds: ["already-in"],
      },
    ],
  });

  drag.onDragStart?.(start);
  playlistDropFor([PLAYLIST_DRAG_TYPE], "road-trip")?.drop();

  assert.deepEqual(added, ["road-trip"]);
  assert.equal(playlistDropFor(["text/uri-list"], "road-trip"), null);
  assert.equal(playlistDropFor([PLAYLIST_DRAG_TYPE], "already-in"), null);

  drag.onDragEnd?.();
  assert.equal(playlistDropFor([PLAYLIST_DRAG_TYPE], "road-trip"), null);
});

test("holding Shift moves songs out of a playlist you can edit, and adds any others", () => {
  const done: string[] = [];
  const add = {
    id: "add-to-playlist",
    label: "Add to playlist",
    addToPlaylist: ({ playlistId }: { playlistId: string }) => done.push(`add ${playlistId}`),
    excludedPlaylistIds: ["source"],
  };
  const move = {
    id: "move-to-playlist",
    label: "Move to playlist",
    moveToPlaylist: ({ playlistId }: { playlistId: string }) => done.push(`move ${playlistId}`),
    excludedPlaylistIds: ["source"],
  };
  const dropOn = (playlistId: string, shift: boolean) =>
    playlistDropFor([PLAYLIST_DRAG_TYPE], playlistId, null, shift);

  playlistDragProps(true, { items: [add, move] }).onDragStart?.(start);
  dropOn("road-trip", false)?.drop();
  dropOn("road-trip", true)?.drop();
  assert.equal(dropOn("source", true), null);

  playlistDragProps(true, { items: [add] }).onDragStart?.(start);
  assert.equal(dropOn("road-trip", true)?.moves, false);
  dropOn("road-trip", true)?.drop();
  assert.deepEqual(done, ["add road-trip", "move road-trip", "add road-trip"]);
});

test("nothing is draggable without an add to playlist action or on touch", () => {
  const add = { id: "add-to-playlist", label: "Add to playlist", addToPlaylist: () => {} };

  assert.deepEqual(playlistDragProps(true, { items: [{ id: "open", label: "Open" }] }), {});
  assert.deepEqual(playlistDragProps(false, { items: [add] }), {});
});
