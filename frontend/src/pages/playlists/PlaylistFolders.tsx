import { FolderActions } from "../../components/FolderActions";
import { FolderCover } from "../../components/FolderCover";
import { FolderCrumbs } from "../../components/FolderCrumbs";
import { LibraryItemMenu, type LibraryMenuItem } from "../../components/LibraryItemMenu";
import RouteLink from "../../components/RouteLink";
import { Plus } from "../../components/icons";
import { folderDragProps, useFolderDrop } from "../../hooks/useFolderDrop.ts";
import { useTouchControls } from "../../hooks/useMediaQuery";
import { folderHref } from "../../navigation/playlistPaths";
import { folderTint } from "../../utils/folderTint.ts";
import {
  folderPath,
  folderSummary,
  type FolderItems,
  type PlaylistGroup,
  type SidebarFolder,
} from "../../utils/sidebarFolders";

export type FolderControls = {
  folders: SidebarFolder[];
  params: URLSearchParams;
  canNest: boolean;
  items: (folder: SidebarFolder) => LibraryMenuItem[];
  onMove: (items: FolderItems, target: string | null) => void;
  onEdit: (folder: SidebarFolder) => void;
  onDelete: (folder: SidebarFolder) => void;
};

function describeGroup<T>(group: PlaylistGroup<T>) {
  const { length } = group.groups;
  const inner = length > 0 && (length === 1 ? "1 folder" : `${length} folders`);
  return [inner, folderSummary(group)].filter(Boolean).join(" · ");
}

export function FolderTile<T>({
  group,
  path,
  controls,
}: {
  group: PlaylistGroup<T>;
  path: string;
  controls: FolderControls;
}) {
  const { folder, color, covers } = group;
  const { folders, params, canNest, items, onMove, onEdit, onDelete } = controls;
  const touch = useTouchControls();
  const { over, dropProps } = useFolderDrop(folders, folder.name, onMove);
  return (
    <article
      className={`folder-tile${over ? " is-drop-into" : ""}`}
      style={folderTint(color)}
      data-library-menu-target
      {...dropProps}
      {...folderDragProps(canNest && !touch, { ids: [], names: [folder.name] }, folder.name)}
    >
      <FolderCover covers={covers} color={color} sizes="2rem" className="folder-tile__cover" />
      <div className="folder-tile__copy">
        <RouteLink
          to={folderHref(folder.name, params)}
          className="card-link folder-tile__name"
          aria-label={`Open ${folder.name}`}
        >
          {folder.name}
        </RouteLink>
        <small>{path || describeGroup(group)}</small>
      </div>
      <FolderActions
        folder={folder}
        items={items(folder)}
        onEdit={() => onEdit(folder)}
        onDelete={() => onDelete(folder)}
      />
    </article>
  );
}

export function FolderHeader<T>({
  group,
  controls,
  createItems,
}: {
  group: PlaylistGroup<T>;
  controls: FolderControls;
  createItems: LibraryMenuItem[];
}) {
  const { folder, color, covers } = group;
  const { folders, params, onMove, items, onEdit, onDelete } = controls;
  return (
    <header className="folder-header">
      <FolderCrumbs
        path={folderPath(folders, folder.parent)}
        folders={folders}
        params={params}
        onMove={onMove}
      />
      <div className="folder-header__row" data-library-menu-target>
        <FolderCover covers={covers} color={color} sizes="3rem" className="folder-header__cover" />
        <div className="folder-header__copy">
          <h1 className="page-title">{folder.name}</h1>
          <p>{describeGroup(group)}</p>
        </div>
        <div className="native-library-header-actions">
          <LibraryItemMenu
            label={folder.name}
            triggerLabel={`Add to ${folder.name}`}
            triggerText="Add"
            triggerIcon={<Plus aria-hidden="true" />}
            triggerClassName="btn btn-secondary"
            menuLabel={`Add to ${folder.name}`}
            contextMenu={false}
            items={createItems}
          />
          <FolderActions
            folder={folder}
            items={items(folder)}
            onEdit={() => onEdit(folder)}
            onDelete={() => onDelete(folder)}
          />
        </div>
      </div>
    </header>
  );
}
