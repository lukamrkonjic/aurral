import type { ReactNode } from "react";
import { useFolderDrop } from "../hooks/useFolderDrop.ts";
import { folderHref } from "../navigation/playlistPaths";
import type { FolderItems, SidebarFolder } from "../utils/sidebarFolders";
import RouteLink from "./RouteLink";
import "./FolderCrumbs.css";

type Shared = {
  folders?: SidebarFolder[];
  params?: URLSearchParams;
  onMove?: ((items: FolderItems, target: string | null) => void) | undefined;
};

function Crumb({
  folder,
  folders = [],
  params,
  onMove,
  children,
}: Shared & { folder: string | null; children: ReactNode }) {
  const { over, dropProps } = useFolderDrop(folders, folder, onMove);
  return (
    <li className={over ? "is-drop-into" : undefined} {...dropProps}>
      <RouteLink to={folderHref(folder, params)}>{children}</RouteLink>
    </li>
  );
}

/** The way back up: Playlists, then every folder in `path`. */
export function FolderCrumbs({ path, ...shared }: Shared & { path: SidebarFolder[] }) {
  return (
    <nav className="folder-crumbs" aria-label="Folder path">
      <ol>
        <Crumb {...shared} folder={null}>
          Playlists
        </Crumb>
        {path.map(({ name }) => (
          <Crumb key={name} {...shared} folder={name}>
            {name}
          </Crumb>
        ))}
      </ol>
    </nav>
  );
}
