import { useState, type DragEvent } from "react";
import { canMoveInto, type FolderItems, type SidebarFolder } from "../utils/sidebarFolders";

const FOLDER_ITEM_DRAG_TYPE = "application/x-aurral-folder-item";

let dragged: FolderItems | null = null;

function showDragTag(event: DragEvent, label: string) {
  const tag = document.createElement("span");
  tag.className = "folder-drag-tag";
  tag.textContent = label;
  document.body.append(tag);
  event.dataTransfer.setDragImage(tag, -14, -10);
  window.setTimeout(() => tag.remove());
}

export function folderDragProps(enabled: boolean, items: FolderItems, label: string) {
  if (!enabled) return {};
  return {
    draggable: true,
    onDragStart: (event: DragEvent) => {
      dragged = items;
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData(FOLDER_ITEM_DRAG_TYPE, "");
      showDragTag(event, label);
    },
    onDragEnd: () => {
      dragged = null;
    },
  };
}

/** Lets playlists and folders dragged from the Playlists page land here. `target` null is the top. */
export function useFolderDrop(
  folders: SidebarFolder[],
  target: string | null,
  onMove: ((items: FolderItems, target: string | null) => void) | undefined,
) {
  const [over, setOver] = useState(false);
  const accepted = ({ dataTransfer }: DragEvent) =>
    onMove &&
    dragged &&
    dataTransfer.types.includes(FOLDER_ITEM_DRAG_TYPE) &&
    canMoveInto(folders, dragged, target)
      ? dragged
      : null;
  return {
    over,
    dropProps: {
      onDragOver: (event: DragEvent) => {
        const items = accepted(event);
        setOver(items !== null);
        if (!items) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
      },
      onDragLeave: (event: DragEvent) => {
        const next = event.relatedTarget;
        if (!(next instanceof Node && event.currentTarget.contains(next))) setOver(false);
      },
      onDrop: (event: DragEvent) => {
        const items = accepted(event);
        setOver(false);
        if (!items) return;
        event.preventDefault();
        onMove?.(items, target);
      },
    },
  };
}
