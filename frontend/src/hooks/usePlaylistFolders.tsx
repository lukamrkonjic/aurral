import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { isFolderColor } from "../../../lib/folderColors.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import { playlistOrderQueryOptions } from "../utils/playlistOrderQuery.ts";
import { usersClient } from "../utils/api/clients/users.ts";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import {
  deleteFolder,
  folderBranch,
  folderPath,
  folderTree,
  moveInto,
  nextFolderColor,
  openFolder,
  undoMove,
  type FolderItems,
  type SidebarOrder,
  type SidebarFolder,
} from "../utils/sidebarFolders";
import { folderHref } from "../navigation/playlistPaths";
import { shownFolder } from "../navigation/shownFolder.ts";
import { Folder, Plus } from "../components/icons";
import type { LibraryMenuItem } from "../components/LibraryItemMenu";
import type { PlaylistStatus } from "../utils/playlistStats.ts";
import { GUEST } from "../utils/server.ts";
import { readStaleView, writeStaleView } from "../utils/staleViewCache.ts";

const SidebarFolderEditor = lazy(() => import("../components/SidebarFolderEditor"));

const isSidebarFolder = (value: unknown): value is SidebarFolder =>
  isRecord(value) &&
  typeof value.name === "string" &&
  (value.parent == null || typeof value.parent === "string") &&
  (value.color == null || isFolderColor(value.color)) &&
  typeof value.collapsed === "boolean" &&
  Array.isArray(value.ids) &&
  value.ids.every((id) => typeof id === "string");

const isSidebarOrder = (value: unknown): value is SidebarOrder =>
  isRecord(value) &&
  Array.isArray(value.ids) &&
  value.ids.every((id) => typeof id === "string") &&
  (value.folders === undefined ||
    (Array.isArray(value.folders) && value.folders.every(isSidebarFolder)));

function usePlaylistOrder() {
  const { user, hasFeature } = useAuth();
  const { showError } = useToast();
  const queryClient = useQueryClient();
  const options = playlistOrderQueryOptions(user?.id);
  const cacheKey = !GUEST && user?.id != null ? `playlists:order:${user.id}` : null;
  const initialData = useMemo(
    () => (cacheKey ? (readStaleView(cacheKey, isSidebarOrder) ?? undefined) : undefined),
    [cacheKey],
  );
  const { data, dataUpdatedAt, isLoading } = useQuery({
    ...options,
    initialData,
    initialDataUpdatedAt: 0,
  });
  useEffect(() => {
    if (cacheKey && data && dataUpdatedAt > 0) writeStaleView(cacheKey, data);
  }, [cacheKey, data, dataUpdatedAt]);
  const mutationKey = ["save-playlist-order", user?.id];
  const { mutate } = useMutation({
    mutationKey,
    scope: { id: "playlist-order" },
    mutationFn: (json: SidebarOrder) =>
      parseResponse(usersClient.me["playlist-order"].$put({ json })),
    onMutate: async (next) => {
      await queryClient.cancelQueries({ queryKey: options.queryKey });
      const previous = queryClient.getQueryData(options.queryKey);
      queryClient.setQueryData(options.queryKey, next);
      return { previous };
    },
    onSuccess: (saved) => {
      if (queryClient.isMutating({ mutationKey }) === 1)
        queryClient.setQueryData(options.queryKey, saved);
    },
    onError: (_error, _order, context) => {
      if (queryClient.isMutating({ mutationKey }) === 1) {
        if (context?.previous) queryClient.setQueryData(options.queryKey, context.previous);
        void queryClient.invalidateQueries({ queryKey: options.queryKey });
      }
      showError("Couldn't save playlist order");
    },
  });

  const canGroup = !!data && hasFeature("playlistFolders");
  const canNest = canGroup && hasFeature("playlistSubfolders");
  const folders = canGroup ? (data.folders ?? []) : [];
  const order = data?.ids ?? [];
  const saveOrder = (ids: string[], nextFolders = folders) => {
    // Saving replaces the whole order, so one built on the last visit's copy drops newer folders.
    if (data && dataUpdatedAt === 0) {
      showError("Your playlists are still loading. Try again in a moment.");
      return;
    }
    const saved = canNest
      ? nextFolders.map((folder) => ({
          ...folder,
          parent: folder.parent ?? null,
          color: folder.color ?? null,
        }))
      : nextFolders;
    mutate({ ids, ...(canGroup && { folders: saved }) });
  };
  const latest = () => queryClient.getQueryData(options.queryKey);
  const ready = dataUpdatedAt > 0;
  return { order, folders, canGroup, canNest, isLoading, ready, saveOrder, latest };
}

/** The folders around a playlist or Flow, from the top down. */
export function usePlaylistPath(id: string) {
  const { folders } = usePlaylistOrder();
  return folderPath(folders, folders.find((folder) => folder.ids.includes(id))?.name);
}

const countOf = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

function describeItems({ ids, names }: FolderItems, status: PlaylistStatus | null | undefined) {
  const [name] = names;
  if (name !== undefined) return `“${name}”`;
  if (ids.length !== 1) return countOf(ids.length, "playlist");
  const entries = [...(status?.staticPlaylists ?? []), ...(status?.flows ?? [])];
  const entry = entries.find(({ id }) => id === ids[0]);
  return entry ? `“${entry.name}”` : "1 playlist";
}

export function usePlaylistFolders(status: PlaylistStatus | null | undefined) {
  const { order, folders, canGroup, canNest, isLoading, ready, saveOrder, latest } =
    usePlaylistOrder();
  const { showSuccess } = useToast();
  const navigate = useNavigate();
  const shown = shownFolder(useLocation());
  const [draft, setDraft] = useState<SidebarFolder | null>(null);
  const saveFolders = (next: SidebarFolder[]) => saveOrder(order, next);

  const move = (items: FolderItems, target: string | null) => {
    saveFolders(moveInto(folders, items, target));
    if (!ready) return;
    const what = describeItems(items, status);
    const undo = () => {
      const now = latest();
      if (now) saveOrder(now.ids, undoMove(now.folders ?? [], folders, items));
    };
    showSuccess({
      message: target === null ? `Moved ${what} out of folders` : `Moved ${what} to ${target}`,
      action: { label: "Undo", onClick: undo },
      duration: 8000,
    });
  };
  const saveDraft = (next: SidebarFolder[], name: string) => {
    saveFolders(next);
    if (draft && draft.name === shown && name !== shown)
      void navigate(folderHref(name), { replace: true });
  };
  const removeFolder = ({ name, parent }: SidebarFolder) => {
    saveFolders(deleteFolder(folders, name));
    if (name === shown) void navigate(folderHref(parent ?? null), { replace: true });
  };
  const showFolder = (name: string) => {
    const next = openFolder(folders, name);
    const changed = next.some(({ collapsed }, index) => collapsed !== folders[index]?.collapsed);
    if (ready && changed) saveFolders(next);
  };
  const newFolder = (
    label: string,
    ids: string[],
    parent: string | null = null,
  ): LibraryMenuItem => ({
    id: "new-folder",
    label,
    icon: Folder,
    closeBeforeSelect: true,
    onSelect: () =>
      setDraft({
        name: "",
        parent,
        color: parent === null ? nextFolderColor(folders) : null,
        collapsed: false,
        ids,
      }),
  });
  const folderItems = (folder: SidebarFolder): LibraryMenuItem[] => {
    if (!canNest) return [];
    const branch = folderBranch(folders, folder.name);
    const targets = folderTree(folders).filter((entry) => !branch.has(entry.folder.name));
    return [
      { ...newFolder("New folder inside…", [], folder.name), icon: Plus },
      {
        id: "move",
        label: "Move to folder",
        icon: Folder,
        disabled: targets.length === 0 && !folder.parent,
        submenuItems: [
          ...targets.map(({ folder: { name }, path }) => ({
            id: `folder-${name}`,
            label: path,
            selected: folder.parent === name,
            radio: true,
            onSelect: () => move({ ids: [], names: [folder.name] }, name),
          })),
          ...(folder.parent
            ? [
                {
                  id: "remove",
                  label: "Remove from folder",
                  separatorBefore: true,
                  onSelect: () => move({ ids: [], names: [folder.name] }, null),
                },
              ]
            : []),
        ],
      },
    ];
  };
  const moveTargets = (ids: string[]): LibraryMenuItem[] => {
    const holds = (folder: SidebarFolder, id: string) => folder.ids.includes(id);
    return [
      { ...newFolder("New folder…", ids), icon: Plus },
      ...folderTree(folders).map(({ folder, path }) => ({
        id: `folder-${folder.name}`,
        label: path,
        selected: ids.every((id) => holds(folder, id)),
        radio: true,
        onSelect: () => move({ ids, names: [] }, folder.name),
      })),
      ...(ids.some((id) => folders.some((folder) => holds(folder, id)))
        ? [
            {
              id: "remove",
              label: "Remove from folder",
              separatorBefore: true,
              onSelect: () => move({ ids, names: [] }, null),
            },
          ]
        : []),
    ];
  };
  const moveItem = (id: string): LibraryMenuItem | undefined =>
    canGroup
      ? { id: "move", label: "Move to folder", icon: Folder, submenuItems: moveTargets([id]) }
      : undefined;
  return {
    order,
    folders,
    isLoading,
    saveOrder,
    saveFolders,
    canGroup,
    canNest,
    move,
    moveTargets,
    moveItem,
    folderItems,
    editFolder: setDraft,
    removeFolder,
    showFolder,
    createItems: canGroup && status ? [newFolder("New folder", [])] : [],
    editor:
      draft && status ? (
        <Suspense fallback={null}>
          <SidebarFolderEditor
            draft={draft}
            folders={folders}
            status={status}
            canColor={canNest}
            onSave={saveDraft}
            onClose={() => setDraft(null)}
          />
        </Suspense>
      ) : null,
  };
}
