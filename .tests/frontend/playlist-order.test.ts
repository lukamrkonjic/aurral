import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  applySidebarDrop,
  canMoveInto,
  deleteFolder,
  findGroup,
  folderPath,
  folderTree,
  foundRows,
  moveFolder,
  moveInto,
  moveToFolder,
  nextFolderColor,
  openFolder,
  OUTSIDE_FOLDERS,
  playlistGroups,
  rowBlocks,
  saveFolder,
  sidebarDrop,
  sidebarRows,
  undoMove,
  type SidebarFolder,
} from "../../frontend/src/utils/sidebarFolders.ts";
import { folderHref } from "../../frontend/src/navigation/playlistPaths.ts";
import { folderAround, shownFolder } from "../../frontend/src/navigation/shownFolder.ts";
import { FOLDER_COLORS } from "../../lib/folderColors.ts";
import { applyCustomOrder } from "../../frontend/src/utils/playlistOrder.ts";

test("a custom order leads and anything it doesn't name keeps its own order after it", () => {
  const items = ["a", "b", "c", "d", "e"].map((id) => ({ id }));

  assert.deepEqual(
    applyCustomOrder(items, ["d", "gone", "b"]).map(({ id }) => id),
    ["d", "b", "a", "c", "e"],
  );
});

test("personal folders use sidebar order, hide collapsed contents and keep loose entries", () => {
  const entries = ["c", "b", "a", "new"].map((id) => ({ id, name: id }));
  const folders = [
    { name: "First", ids: ["a", "b", "gone"], collapsed: false },
    { name: "Later", ids: ["c"], collapsed: true },
  ];
  const names = (groups: typeof folders) => sidebarRows(entries, groups).map((row) => row.name);
  const rows = sidebarRows(entries, folders);
  assert.deepEqual(names(folders), ["First", "b", "a", "Later", "new"]);
  assert.ok(rows[0] && "count" in rows[0] && rows[0].count === 2);
  const moved = moveToFolder(folders, ["a", "new"], "Later");
  assert.deepEqual(names(moved), ["First", "b", "Later"]);
  assert.deepEqual(names(moveToFolder(moved, ["a"])), ["First", "b", "Later", "a"]);
  assert.deepEqual(names([]), ["c", "b", "a", "new"]);
});

test("the playlist grid keeps sort order, new imports and collapsed counts without moving Flows", () => {
  const entries = ["b", "new", "a"].map((id) => ({ id, name: id }));
  const folders = [
    { name: "Sets", ids: ["a", "flow", "b"], collapsed: true },
    { name: "Empty", ids: [], collapsed: false },
  ];
  const { groups, loose } = playlistGroups(entries, folders);
  assert.deepEqual(
    groups.map((group) => group.items.map((item) => item.id)),
    [["b", "a"], []],
  );
  assert.deepEqual(
    loose.map((item) => item.id),
    ["new"],
  );
  const moved = moveToFolder(folders, ["new"], "Sets");
  assert.deepEqual(playlistGroups(entries, moved).loose, []);
  assert.deepEqual(moved[0]?.ids, ["a", "flow", "b", "new"]);
  assert.deepEqual(playlistGroups(entries, []).loose, entries);
});

const folder = (name: string, parent: string | null = null, ids: string[] = []): SidebarFolder => ({
  name,
  parent,
  collapsed: false,
  ids,
});
const nested = [
  folder("Rock", null, ["r"]),
  folder("Moods", null, ["m"]),
  folder("90s", "Rock", ["n"]),
  folder("Grunge", "90s", ["g"]),
];
const songs = ["r", "m", "n", "g", "loose"].map((id) => ({ id, name: id }));
const outline = (folders: SidebarFolder[]) =>
  sidebarRows(songs, folders).map(({ name, depth }) => "-".repeat(depth) + name);
const paths = (folders: SidebarFolder[]) => folderTree(folders).map(({ path }) => path);

test("folders inside folders show as a tree and count everything below them", () => {
  assert.deepEqual(outline(nested), [
    "Rock",
    "-90s",
    "--Grunge",
    "---g",
    "--n",
    "-r",
    "Moods",
    "-m",
    "loose",
  ]);
  const [rock] = playlistGroups(songs, nested).groups;
  assert.equal(rock?.count, 3);
  assert.deepEqual(paths([folder("Lost", "deleted")]), ["Lost"]);
});

test("a folder moves with everything in it but never into itself", () => {
  assert.deepEqual(paths(moveFolder(nested, "90s", { parent: "Moods" })), [
    "Rock",
    "Moods",
    "Moods / 90s",
    "Moods / 90s / Grunge",
  ]);
  assert.deepEqual(paths(moveFolder(nested, "Moods", { before: "Rock" })).slice(0, 2), [
    "Moods",
    "Rock",
  ]);
  assert.equal(moveFolder(nested, "Rock", { parent: "Grunge" }), nested);
});

test("deleting a folder moves its contents up, and renaming one keeps its subfolders", () => {
  const deleted = deleteFolder(nested, "90s");
  assert.deepEqual(paths(deleted), ["Rock", "Rock / Grunge", "Moods"]);
  assert.deepEqual(deleted.find(({ name }) => name === "Rock")?.ids, ["r", "n"]);
  assert.deepEqual(outline(deleteFolder(nested, "Moods")).slice(-2), ["m", "loose"]);

  const renamed = saveFolder(nested, "90s", folder("Nineties", "Rock", ["n", "loose"]));
  assert.deepEqual(paths(renamed).slice(0, 3), [
    "Rock",
    "Rock / Nineties",
    "Rock / Nineties / Grunge",
  ]);
  assert.deepEqual(paths(saveFolder(nested, "", folder("Live", "Moods"))).slice(-2), [
    "Moods",
    "Moods / Live",
  ]);
});

test("dropping in the sidebar moves playlists and folders to the place shown", () => {
  const rows = sidebarRows(songs, nested);
  const ids = songs.map(({ id }) => id);
  const drop = (dragged: string, over: string, ratio: number) => {
    const place = sidebarDrop(rows, dragged, over, ratio);
    assert.ok(place, `${dragged} can drop on ${over}`);
    return applySidebarDrop(rows, dragged, place, ids, nested);
  };

  assert.deepEqual(outline(drop("loose", "folder:Moods", 0.9).folders).slice(-2), ["-m", "-loose"]);
  const beside = drop("loose", "g", 0.2);
  assert.deepEqual(beside.ids, ["r", "m", "n", "loose", "g"]);
  assert.ok(beside.folders.find(({ name }) => name === "Grunge")?.ids.includes("loose"));

  const out = drop("g", OUTSIDE_FOLDERS, 0.5);
  assert.deepEqual(outline(out.folders).slice(-2), ["g", "loose"]);
  assert.deepEqual(paths(drop("folder:90s", OUTSIDE_FOLDERS, 0.5).folders), [
    "Rock",
    "Moods",
    "90s",
    "90s / Grunge",
  ]);
  assert.deepEqual(paths(drop("folder:Moods", "folder:90s", 0.5).folders), [
    "Rock",
    "Rock / 90s",
    "Rock / 90s / Grunge",
    "Rock / 90s / Moods",
  ]);
  assert.deepEqual(paths(drop("folder:Moods", "folder:Rock", 0.1).folders)[0], "Moods");
  assert.equal(sidebarDrop(rows, "g", "g", 0.5), null);
});

test("opening a folder leaves one way down and closes the rest", () => {
  const open = openFolder(nested, "90s").filter(({ collapsed }) => !collapsed);
  assert.deepEqual(
    open.map(({ name }) => name),
    ["Rock", "90s"],
  );
  assert.deepEqual(
    folderPath(nested, "Grunge").map(({ name }) => name),
    ["Rock", "90s", "Grunge"],
  );
  assert.deepEqual(folderPath(nested, "Gone"), []);
  const blocks = rowBlocks(sidebarRows(songs, nested)).map((rows) => rows.map(({ name }) => name));
  assert.deepEqual(blocks, [["Rock", "90s", "Grunge", "g", "n", "r"], ["Moods", "m"], ["loose"]]);
});

test("inner folders take the color around them, and a new folder gets the least used one", () => {
  const colored = nested.map((entry) =>
    entry.name === "Rock" ? { ...entry, color: "red" as const } : entry,
  );
  const { groups } = playlistGroups(songs, colored);
  assert.equal(findGroup(groups, "Grunge")?.color, "red");
  assert.equal(findGroup(groups, "Moods")?.color, null);
  assert.deepEqual(findGroup(groups, "Rock")?.covers, ["r", "n", "g"]);
  assert.equal(
    nextFolderColor(colored),
    FOLDER_COLORS.find((color) => color !== "red"),
  );
});

test("several playlists and folders move together, and undo puts back only those", () => {
  const items = { ids: ["g", "loose"], names: ["90s"] };
  const moved = moveInto(nested, items, "Moods");
  assert.deepEqual(outline(moved), [
    "Rock",
    "-r",
    "Moods",
    "-90s",
    "--Grunge",
    "--n",
    "-m",
    "-g",
    "-loose",
  ]);
  const since = moveToFolder(moved, ["m"], "Rock");
  const undone = undoMove(since, nested, items);
  assert.deepEqual(paths(undone), ["Rock", "Rock / 90s", "Rock / 90s / Grunge", "Moods"]);
  assert.deepEqual(outline(undone).slice(-3), ["-m", "Moods", "loose"]);

  assert.equal(canMoveInto(nested, { ids: ["g"], names: [] }, "Grunge"), false);
  assert.equal(canMoveInto(nested, { ids: [], names: ["Rock"] }, "Grunge"), false);
  assert.equal(canMoveInto(nested, { ids: [], names: ["Rock"] }, null), false);
  assert.equal(canMoveInto(nested, { ids: ["g"], names: [] }, null), true);
});

test("search finds folders and playlists at any depth and says where they are", () => {
  const found = foundRows(songs, nested, " G ").map(({ name, path }) => [name, path]);
  assert.deepEqual(found, [
    ["Grunge", "Rock / 90s"],
    ["g", "Rock / 90s / Grunge"],
  ]);
});

test("a folder has its own address, and a playlist page knows the folder around it", () => {
  const href = folderHref("R&B / Soul", new URLSearchParams("sort=name&dir=desc&folder=Rock"));
  assert.equal(href, "/library/playlists?sort=name&dir=desc&folder=R%26B+%2F+Soul");
  assert.equal(folderHref(null), "/library/playlists");
  const at = (address: string) => {
    const { pathname, search } = new URL(address, "https://aurral.example");
    return { pathname, search };
  };
  assert.equal(shownFolder(at(href)), "R&B / Soul");
  assert.equal(shownFolder(at("/library/tracks?folder=Rock")), null);
  assert.equal(folderAround(nested, at("/library/playlists/n")), "90s");
  assert.equal(folderAround(nested, at("/flows/g")), "Grunge");
  assert.equal(folderAround(nested, at("/library/playlists/loose")), null);
});
