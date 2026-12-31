import { useEffect, useState, type DragEvent, type SyntheticEvent } from "react";
import { FolderActions } from "./FolderActions";
import { FolderCover } from "./FolderCover";
import type { LibraryMenuItem } from "./LibraryItemMenu";
import RouteLink from "./RouteLink";
import { ChevronRight } from "./icons";
import { useFolderDrop } from "../hooks/useFolderDrop.ts";
import { folderHref } from "../navigation/playlistPaths";
import {
  folderSummary,
  type FolderItems,
  type FolderRow,
  type SidebarFolder,
} from "../utils/sidebarFolders";
import { PLAYLIST_DRAG_TYPE } from "../utils/playlistDrag.ts";
import { useSidebarRowDrag, type SidebarDragState } from "./SidebarDragList";

const OPEN_DELAY_MS = 600;

export type SidebarFolderControls = {
  folders: SidebarFolder[];
  items: (folder: SidebarFolder) => LibraryMenuItem[];
  onMove: ((items: FolderItems, target: string | null) => void) | undefined;
  onSpringOpen: (name: string) => void;
  onVisit: (name: string) => void;
  onToggle: (row: FolderRow) => void;
  onEdit: (folder: SidebarFolder) => void;
  onDelete: (folder: SidebarFolder) => void;
};

/** Takes playlists, folders and songs dragged over a folder, and opens it when they are held there. */
function useSidebarFolderDrop(
  { id, name, open }: FolderRow,
  { drop }: SidebarDragState,
  iconsOnly: boolean,
  { folders, onMove, onSpringOpen }: SidebarFolderControls,
) {
  const { over, dropProps } = useFolderDrop(folders, name, onMove);
  const [songOver, setSongOver] = useState(false);
  const held = over || songOver || (drop?.id === id && drop.at === "into");
  const waiting = held && !open && !iconsOnly;
  useEffect(() => {
    if (!waiting) return undefined;
    const timeout = window.setTimeout(() => onSpringOpen(name), OPEN_DELAY_MS);
    return () => window.clearTimeout(timeout);
  }, [waiting, name, onSpringOpen]);
  return {
    over,
    dropProps: {
      ...dropProps,
      onDragEnter: ({ dataTransfer }: DragEvent<HTMLElement>) =>
        setSongOver(dataTransfer.types.includes(PLAYLIST_DRAG_TYPE)),
      onDragLeave: (event: DragEvent<HTMLElement>) => {
        dropProps.onDragLeave(event);
        const next = event.relatedTarget;
        if (!(next instanceof Node && event.currentTarget.contains(next))) setSongOver(false);
      },
      onDrop: (event: DragEvent<HTMLElement>) => {
        dropProps.onDrop(event);
        setSongOver(false);
      },
    },
  };
}

function RowControls({ row, controls }: { row: FolderRow; controls: SidebarFolderControls }) {
  const { name, folder, open, path } = row;
  return (
    <>
      <FolderActions
        folder={folder}
        items={controls.items(folder)}
        onEdit={() => controls.onEdit(folder)}
        onDelete={() => controls.onDelete(folder)}
      />
      {path === undefined ? (
        <button
          type="button"
          className="sidebar-folder__toggle"
          aria-expanded={open}
          aria-label={`${open ? "Close" : "Open"} ${name}`}
          onClick={() => controls.onToggle(row)}
        >
          <ChevronRight aria-hidden="true" />
        </button>
      ) : null}
    </>
  );
}

export function SidebarFolderRow({
  row,
  active,
  around,
  drag,
  canDrag,
  iconsOnly,
  onTooltip,
  controls,
}: {
  row: FolderRow;
  active: boolean;
  around: boolean;
  drag: SidebarDragState;
  canDrag: boolean;
  iconsOnly: boolean;
  onTooltip?: ((event: SyntheticEvent<HTMLElement>) => void) | undefined;
  controls: SidebarFolderControls;
}) {
  const { id, name, color, covers, path } = row;
  const { ref, listeners, className, style } = useSidebarRowDrag(id, row.depth, drag, !canDrag);
  const { over, dropProps } = useSidebarFolderDrop(row, drag, iconsOnly, controls);

  const summary = path === undefined ? folderSummary(row) : path || "Folder";
  const state = [
    active && " is-active",
    around && " is-around",
    className,
    over && " is-drop-into",
  ].filter(Boolean);
  return (
    <div
      ref={ref}
      style={style}
      className={`sidebar-link sidebar-link--${iconsOnly ? "icons" : "full"} sidebar-folder${state.join("")}`}
      data-library-menu-target
      {...dropProps}
      onPointerDown={(event) => {
        listeners?.onPointerDown?.(event);
      }}
      onMouseEnter={onTooltip}
      onFocus={onTooltip}
    >
      <RouteLink
        to={folderHref(name)}
        className="card-link sidebar-playlist__link"
        aria-current={active ? "page" : undefined}
        aria-label={iconsOnly ? name : undefined}
        draggable={false}
        onDragStart={(event) => event.preventDefault()}
        onClick={() => controls.onVisit(name)}
      >
        <FolderCover covers={covers} color={color} sizes="1rem" className="sidebar-folder__cover" />
        {iconsOnly ? (
          <span className="sidebar-tooltip">{name}</span>
        ) : (
          <span className="sidebar-playlist__copy">
            <span className="sidebar-link__label">{name}</span>
            <small>{summary}</small>
          </span>
        )}
      </RouteLink>
      {iconsOnly ? null : <RowControls row={row} controls={controls} />}
    </div>
  );
}
