import { lazy, Suspense, useState, type SyntheticEvent } from "react";
import { useLocation } from "react-router";
import { usePlaylistFolders } from "../hooks/usePlaylistFolders.tsx";
import { PLAYLISTS_PATH } from "../navigation/playlistPaths";
import { shownFolder } from "../navigation/shownFolder.ts";
import RouteLink from "./RouteLink";
import { LibraryItemMenu, type LibraryMenuItem } from "./LibraryItemMenu";
import { ChevronRight, ListMusic, Plus, RotateCcw } from "./icons";
import TooltipButton from "./TooltipButton";
import type { PlaylistStatus } from "../utils/playlistStats.ts";
import type { SidebarMenuTarget } from "./SidebarPlaylistMenu";
import { usePlaylistCreation } from "../hooks/usePlaylistCreation";
import { chromeModules } from "../navigation/chromeModules.ts";
import { eagerLazy } from "../navigation/eagerLazy.tsx";

const SidebarSortablePlaylists = eagerLazy(chromeModules.sidebarSortablePlaylists);
const SidebarPlaylistMenu = lazy(() => import("./SidebarPlaylistMenu"));

type SidebarPlaylistsProps = {
  status: PlaylistStatus | undefined;
  iconsOnly: boolean;
  onTooltip?: (event: SyntheticEvent<HTMLElement>) => void;
};

function CreateMenu({ items, onCreate }: { items: LibraryMenuItem[]; onCreate: () => void }) {
  return items.length > 1 ? (
    <LibraryItemMenu
      label="Playlist"
      triggerLabel="New playlist"
      triggerClassName="btn btn-ghost btn-icon sidebar-playlists__create"
      triggerIcon={<Plus aria-hidden="true" />}
      contextMenu={false}
      menuLabel="Create playlist"
      items={items}
    />
  ) : (
    <TooltipButton
      label="New playlist"
      className="btn btn-ghost btn-icon sidebar-playlists__create"
      onClick={onCreate}
    >
      <Plus aria-hidden="true" />
    </TooltipButton>
  );
}

function SidebarPlaylists({ status, iconsOnly, onTooltip }: SidebarPlaylistsProps) {
  const location = useLocation();
  const active = location.pathname === PLAYLISTS_PATH && shownFolder(location) === null;
  const {
    order,
    folders,
    canNest,
    isLoading,
    saveOrder,
    canGroup,
    move,
    moveItem,
    folderItems,
    editFolder,
    removeFolder,
    showFolder,
    createItems,
    editor,
  } = usePlaylistFolders(status);
  const creation = usePlaylistCreation();
  const [menu, setMenu] = useState<SidebarMenuTarget | null>(null);
  return (
    <nav className="sidebar-playlists" aria-label="Your playlists">
      {iconsOnly ? (
        <RouteLink
          to="/library/playlists"
          className={`sidebar-link sidebar-link--icons${active ? " is-active" : ""}`}
          aria-current={active ? "page" : undefined}
          aria-label="Playlists"
          onMouseEnter={onTooltip}
          onFocus={onTooltip}
        >
          <ListMusic className="sidebar-link__icon" aria-hidden="true" />
          <span className="sidebar-tooltip">Playlists</span>
        </RouteLink>
      ) : (
        <div className="sidebar-playlists__head-row" data-library-menu-target>
          <RouteLink
            to="/library/playlists"
            className="sidebar-playlists__head"
            aria-current={active ? "page" : undefined}
          >
            Playlists <ChevronRight aria-hidden="true" />
          </RouteLink>
          {order.length > 0 ? (
            <LibraryItemMenu
              label="Playlists"
              triggerLabel="Playlist order"
              triggerClassName="native-library-item-menu__trigger sidebar-playlists__menu"
              items={[
                {
                  id: "reset",
                  label: "Reset order",
                  icon: RotateCcw,
                  onSelect: () => saveOrder([]),
                },
              ]}
            />
          ) : null}
          <CreateMenu items={[...creation.items, ...createItems]} onCreate={creation.openCreate} />
        </div>
      )}
      {creation.dialog}
      {editor}
      {status && !isLoading ? (
        <Suspense fallback={null}>
          <SidebarSortablePlaylists
            status={status}
            order={order}
            folders={folders}
            iconsOnly={iconsOnly}
            onTooltip={onTooltip}
            onReorder={saveOrder}
            canNest={canNest}
            folderControls={{
              items: folderItems,
              onMove: canGroup ? move : undefined,
              onVisit: showFolder,
              onEdit: editFolder,
              onDelete: removeFolder,
            }}
            onMenu={(target) => setMenu({ ...target, move: moveItem(target.id) })}
          />
        </Suspense>
      ) : null}
      {menu && status ? (
        <Suspense fallback={null}>
          <SidebarPlaylistMenu target={menu} status={status} />
        </Suspense>
      ) : null}
    </nav>
  );
}

export default SidebarPlaylists;
