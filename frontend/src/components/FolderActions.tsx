import { useState } from "react";
import { LibraryItemMenu, type LibraryMenuItem } from "./LibraryItemMenu";
import { Pencil, Trash2 } from "./icons";
import { ConfirmModal } from "./ConfirmModal";
import type { SidebarFolder } from "../utils/sidebarFolders";

export function FolderActions({
  folder,
  items,
  onEdit,
  onDelete,
}: {
  folder: SidebarFolder;
  items: LibraryMenuItem[];
  onEdit: () => void;
  onDelete: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  return (
    <>
      <LibraryItemMenu
        label={folder.name}
        triggerLabel={`More for ${folder.name}`}
        items={[
          {
            id: "edit",
            label: "Edit folder…",
            icon: Pencil,
            closeBeforeSelect: true,
            onSelect: onEdit,
          },
          ...items,
          {
            id: "delete",
            label: "Delete folder…",
            icon: Trash2,
            danger: true,
            closeBeforeSelect: true,
            onSelect: () => setConfirming(true),
          },
        ]}
      />
      <ConfirmModal
        open={confirming}
        title="Delete folder?"
        body={`Delete “${folder.name}”? Everything inside is kept and moves ${folder.parent ? `to “${folder.parent}”` : "out of the folder"}.`}
        confirmLabel="Delete folder"
        busyLabel="Deleting"
        onCancel={() => setConfirming(false)}
        onConfirm={onDelete}
      />
    </>
  );
}
