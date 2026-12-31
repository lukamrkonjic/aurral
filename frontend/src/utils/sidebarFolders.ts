import type { InferResponseType } from "hono/client";
import { FOLDER_COLORS, type FolderColor } from "../../../lib/folderColors.ts";
import type { usersClient } from "./api/clients/users.ts";

export type SidebarOrder = InferResponseType<
  (typeof usersClient.me)["playlist-order"]["$get"],
  200
>;
export type SidebarFolder = NonNullable<SidebarOrder["folders"]>[number];

export function moveToFolder(folders: SidebarFolder[], ids: string[], target?: string) {
  const moving = new Set(ids);
  return folders.map((folder) => {
    const remaining = folder.ids.filter((id) => !moving.has(id));
    return { ...folder, ids: folder.name === target ? [...remaining, ...moving] : remaining };
  });
}

const childrenOf = (folders: SidebarFolder[], parent: string | null) => {
  const names = new Set(folders.map(({ name }) => name));
  return folders.filter((folder) => {
    const inside = folder.parent && names.has(folder.parent) ? folder.parent : null;
    return inside === parent;
  });
};

/** Every folder with its depth and path, in the order the sidebar shows them. */
export function folderTree(folders: SidebarFolder[]) {
  const tree: { folder: SidebarFolder; path: string }[] = [];
  const visit = (parent: string | null, prefix: string) => {
    for (const folder of childrenOf(folders, parent)) {
      const path = prefix + folder.name;
      tree.push({ folder, path });
      visit(folder.name, `${path} / `);
    }
  };
  visit(null, "");
  return tree;
}

/** The folder itself and every folder below it. */
export function folderBranch(folders: SidebarFolder[], name: string) {
  const branch = new Set([name]);
  for (const { folder } of folderTree(folders))
    if (folder.parent && branch.has(folder.parent)) branch.add(folder.name);
  return branch;
}

/** The folder and the folders it sits in, from the top down. */
export function folderPath(folders: SidebarFolder[], name: string | null | undefined) {
  const path: SidebarFolder[] = [];
  let at = folders.find((folder) => folder.name === name);
  while (at && !path.includes(at)) {
    path.unshift(at);
    const { parent } = at;
    at = folders.find((folder) => folder.name === parent);
  }
  return path;
}

/** Opens one folder and closes every other branch, so the sidebar shows a single way down. */
export function openFolder(folders: SidebarFolder[], name: string) {
  const path = folderPath(folders, name);
  return folders.map((folder) => ({ ...folder, collapsed: !path.includes(folder) }));
}

export function nextFolderColor(folders: SidebarFolder[]) {
  const uses = (color: FolderColor) => folders.filter((folder) => folder.color === color).length;
  return FOLDER_COLORS.reduce((best, color) => (uses(color) < uses(best) ? color : best));
}

type FolderPlace = { parent?: string | null | undefined; before?: string; after?: string };

export function moveFolder(
  folders: SidebarFolder[],
  name: string,
  { parent = null, before, after }: FolderPlace,
) {
  const folder = folders.find((entry) => entry.name === name);
  if (!folder || (parent !== null && folderBranch(folders, name).has(parent))) return folders;
  const others = folders.filter((entry) => entry !== folder);
  const beside = others.findIndex((entry) => entry.name === (before ?? after));
  const offset = after === undefined ? 0 : 1;
  const at = beside < 0 ? others.length : beside + offset;
  return others.toSpliced(at, 0, { ...folder, parent });
}

export type FolderItems = { ids: string[]; names: string[] };

export function canMoveInto(
  folders: SidebarFolder[],
  { ids, names }: FolderItems,
  target: string | null,
) {
  const path = folderPath(folders, target).map((folder) => folder.name);
  if (names.some((name) => path.includes(name))) return false;
  const holder = (id: string) => folders.find((folder) => folder.ids.includes(id))?.name ?? null;
  const parent = (name: string) => folderPath(folders, name).at(-2)?.name ?? null;
  return ids.some((id) => holder(id) !== target) || names.some((name) => parent(name) !== target);
}

export function moveInto(
  folders: SidebarFolder[],
  { ids, names }: FolderItems,
  target: string | null,
) {
  const placed = names.reduce((next, name) => moveFolder(next, name, { parent: target }), folders);
  return ids.length > 0 ? moveToFolder(placed, ids, target ?? undefined) : placed;
}

/** Puts the items back where `before` had them and keeps every other change made since. */
export function undoMove(
  folders: SidebarFolder[],
  before: SidebarFolder[],
  { ids, names }: FolderItems,
) {
  const parents = names.reduce((next, name) => {
    const parent = before.find((folder) => folder.name === name)?.parent ?? null;
    return moveFolder(next, name, { parent });
  }, folders);
  return ids.reduce((next, id) => {
    const holder = before.find((folder) => folder.ids.includes(id));
    return moveToFolder(next, [id], holder?.name);
  }, parents);
}

/** Saves a new or edited folder, taking its playlists out of the folders they were in. */
export function saveFolder(folders: SidebarFolder[], name: string, saved: SidebarFolder) {
  const next = folders.map((entry) => {
    if (entry.name === name) return saved;
    return entry.parent === name ? { ...entry, parent: saved.name } : entry;
  });
  if (!folders.some((entry) => entry.name === name)) next.push(saved);
  return moveToFolder(next, saved.ids, saved.name);
}

/** What was inside moves up one level. */
export function deleteFolder(folders: SidebarFolder[], name: string) {
  const folder = folders.find((entry) => entry.name === name);
  if (!folder) return folders;
  const parent = folder.parent ?? null;
  return (parent === null ? folders : moveToFolder(folders, folder.ids, parent))
    .filter((entry) => entry.name !== name)
    .map((entry) => (entry.parent === name ? { ...entry, parent } : entry));
}

export type FolderRow = {
  id: string;
  name: string;
  depth: number;
  folder: SidebarFolder;
  color: FolderColor | null;
  covers: string[];
  open: boolean;
  count: number;
  path?: string;
};
type EntryRow<T> = {
  id: string;
  name: string;
  depth: number;
  folder?: SidebarFolder | undefined;
  entry: T;
  path?: string;
};
export type SidebarRow<T> = FolderRow | EntryRow<T>;

export type PlaylistGroup<T> = {
  folder: SidebarFolder;
  /** Its own color, or that of the nearest folder around it that has one. */
  color: FolderColor | null;
  covers: string[];
  items: T[];
  groups: PlaylistGroup<T>[];
  count: number;
};

export const folderSummary = ({ count }: { count: number }) => {
  if (count === 0) return "Empty";
  return count === 1 ? "1 playlist" : `${count} playlists`;
};

const COVER_COUNT = 4;

export function playlistGroups<T extends { id: string; name: string }>(
  entries: T[],
  folders: SidebarFolder[],
) {
  const items = new Map(folders.map((folder) => [folder.name, [] as T[]]));
  const membership = new Map<string, T[] | undefined>();
  for (const folder of folders)
    for (const id of folder.ids) membership.set(id, items.get(folder.name));
  const loose: T[] = [];
  for (const entry of entries) (membership.get(entry.id) ?? loose).push(entry);

  const build = (parent: string | null, around: FolderColor | null): PlaylistGroup<T>[] =>
    childrenOf(folders, parent).map((folder) => {
      const color = folder.color ?? around;
      const groups = build(folder.name, color);
      const own = items.get(folder.name) ?? [];
      const count = groups.reduce((sum, group) => sum + group.count, own.length);
      const covers = [...own.map(({ id }) => id), ...groups.flatMap((group) => group.covers)];
      return { folder, color, covers: covers.slice(0, COVER_COUNT), items: own, groups, count };
    });
  return { groups: build(null, null), loose };
}

export function findGroup<T>(groups: PlaylistGroup<T>[], name: string): PlaylistGroup<T> | null {
  for (const group of groups) {
    const found = group.folder.name === name ? group : findGroup(group.groups, name);
    if (found) return found;
  }
  return null;
}

/** Every folder and playlist whose name matches, each with the path to where it is. */
export function searchGroups<T extends { name: string }>(
  { groups, loose }: { groups: PlaylistGroup<T>[]; loose: T[] },
  query: string,
) {
  const wanted = query.trim().toLocaleLowerCase();
  const matches = ({ name }: { name: string }) => name.toLocaleLowerCase().includes(wanted);
  const found: { groups: { group: PlaylistGroup<T>; path: string }[]; items: FoundItem<T>[] } = {
    groups: [],
    items: [],
  };
  const visit = (list: PlaylistGroup<T>[], path: string) => {
    for (const group of list) {
      const inside = path ? `${path} / ${group.folder.name}` : group.folder.name;
      if (matches(group.folder)) found.groups.push({ group, path });
      for (const entry of group.items.filter(matches)) found.items.push({ entry, path: inside });
      visit(group.groups, inside);
    }
  };
  visit(groups, "");
  for (const entry of loose.filter(matches)) found.items.push({ entry, path: "" });
  return found;
}
type FoundItem<T> = { entry: T; path: string };

const NONE: ReadonlySet<string> = new Set();

export function sidebarRows<T extends { id: string; name: string }>(
  entries: T[],
  folders: SidebarFolder[],
  {
    opened = NONE,
    closed = NONE,
  }: { opened?: ReadonlySet<string>; closed?: ReadonlySet<string> } = {},
) {
  const { groups, loose } = playlistGroups(entries, folders);
  const rows: SidebarRow<T>[] = [];
  const visit = (list: PlaylistGroup<T>[], depth: number) => {
    for (const { items, groups: inner, ...group } of list) {
      const { folder } = group;
      const { name } = folder;
      const open = !closed.has(name) && (!folder.collapsed || opened.has(name));
      rows.push({ ...group, id: `folder:${name}`, name, depth, open });
      if (!open) continue;
      visit(inner, depth + 1);
      for (const entry of items)
        rows.push({ id: entry.id, name: entry.name, depth: depth + 1, folder, entry });
    }
  };
  visit(groups, 0);
  for (const entry of loose) rows.push({ id: entry.id, name: entry.name, depth: 0, entry });
  return rows;
}

export function foundRows<T extends { id: string; name: string }>(
  entries: T[],
  folders: SidebarFolder[],
  query: string,
) {
  const { groups, items } = searchGroups(playlistGroups(entries, folders), query);
  const rows: SidebarRow<T>[] = groups.map(({ group: { folder, color, covers, count }, path }) => {
    const { name } = folder;
    return {
      id: `folder:${name}`,
      name,
      depth: 0,
      folder,
      color,
      covers,
      count,
      open: false,
      path,
    };
  });
  for (const { entry, path } of items)
    rows.push({ id: entry.id, name: entry.name, depth: 0, entry, path });
  return rows;
}

/** A folder at the top level and everything it shows below it, or a playlist on its own. */
export function rowBlocks<T>(rows: SidebarRow<T>[]) {
  const blocks: SidebarRow<T>[][] = [];
  for (const row of rows) {
    if (row.depth === 0) blocks.push([row]);
    else blocks.at(-1)?.push(row);
  }
  return blocks;
}

export const isFolderRow = <T>(row: SidebarRow<T>): row is FolderRow => "count" in row;

export const OUTSIDE_FOLDERS = "outside-folders";

export type SidebarDrop = { id: string; at: "into" | "before" | "after" };

function folderDrop<T>(rows: SidebarRow<T>[], over: SidebarRow<T>, ratio: number): SidebarDrop {
  if (!isFolderRow(over)) {
    return { id: over.folder ? `folder:${over.folder.name}` : OUTSIDE_FOLDERS, at: "into" };
  }
  if (ratio < 0.25) return { id: over.id, at: "before" };
  const next = rows[rows.indexOf(over) + 1];
  const showsContents = next !== undefined && next.depth > over.depth;
  return { id: over.id, at: ratio > 0.75 && !showsContents ? "after" : "into" };
}

/** Where a dragged row lands. `ratio` is how far down the row under the pointer is, from 0 to 1. */
export function sidebarDrop<T>(
  rows: SidebarRow<T>[],
  activeId: string,
  overId: string,
  ratio: number,
): SidebarDrop | null {
  if (overId === OUTSIDE_FOLDERS) return { id: overId, at: "into" };
  const active = rows.find((row) => row.id === activeId);
  const over = rows.find((row) => row.id === overId);
  if (!active || !over || active === over) return null;
  if (isFolderRow(active)) return folderDrop(rows, over, ratio);
  if (isFolderRow(over)) return { id: over.id, at: "into" };
  return { id: over.id, at: ratio < 0.5 ? "before" : "after" };
}

function dropFolder<T>(
  folders: SidebarFolder[],
  name: string,
  over: SidebarRow<T> | undefined,
  at: SidebarDrop["at"],
) {
  if (!over || !isFolderRow(over)) return moveFolder(folders, name, {});
  if (at === "into") return moveFolder(folders, name, { parent: over.name });
  return moveFolder(folders, name, { parent: over.folder.parent, [at]: over.name });
}

/** The order and folders after a drop. `ids` is every playlist in its current order. */
export function applySidebarDrop<T>(
  rows: SidebarRow<T>[],
  activeId: string,
  drop: SidebarDrop,
  ids: string[],
  folders: SidebarFolder[],
) {
  const active = rows.find((row) => row.id === activeId);
  const over = rows.find((row) => row.id === drop.id);
  if (!active) return { ids, folders };
  if (isFolderRow(active)) return { ids, folders: dropFolder(folders, active.name, over, drop.at) };
  const target = over?.folder?.name;
  const moved =
    target === active.folder?.name ? folders : moveToFolder(folders, [active.id], target);
  if (!over || isFolderRow(over)) return { ids, folders: moved };
  const others = ids.filter((id) => id !== active.id);
  const at = others.indexOf(over.id) + (drop.at === "after" ? 1 : 0);
  return { ids: others.toSpliced(at, 0, active.id), folders: moved };
}
