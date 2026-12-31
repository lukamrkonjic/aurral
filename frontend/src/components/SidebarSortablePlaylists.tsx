import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type MouseEvent,
  type SyntheticEvent,
} from "react";
import { useLocation, useNavigate } from "react-router";
import { useCatalogPlayback } from "../hooks/useCatalogPlayback";
import { useTouchControls } from "../hooks/useMediaQuery";
import { folderHref } from "../navigation/playlistPaths";
import { folderAround, shownFolder } from "../navigation/shownFolder.ts";
import { folderTint } from "../utils/folderTint.ts";
import { applyCustomOrder } from "../utils/playlistOrder";
import type { PlaylistStatus, StaticPlaylist } from "../utils/playlistStats";
import { isOwnOrShared } from "../../../lib/playlistOwnership.ts";
import { useAuth } from "../contexts/AuthContext";
import { CatalogPlaybackButton } from "./CatalogPlaybackButton";
import { flowMenu, libraryPlaylistMenu } from "./PlaylistCard";
import type { PlaybackControl } from "./playbackAction";
import RouteLink from "./RouteLink";
import { SidebarDragList, useSidebarRowDrag, type SidebarDragState } from "./SidebarDragList";
import { usePlaylistArtwork } from "../hooks/usePlaylistArtwork.ts";
import { PlaylistArtworkThumb } from "./PlaylistArtworkThumb.tsx";
import type { SidebarMenuTarget } from "./SidebarPlaylistMenu";
import { playlistDropFor } from "../utils/playlistDrag.ts";
import { useTrackSaveActions } from "../hooks/useTrackSaveActions";
import type { AddTracks } from "./LibraryItemMenu";
import { SearchField } from "./SearchField";
import { SidebarFolderRow, type SidebarFolderControls } from "./SidebarFolderRow";
import {
  applySidebarDrop,
  folderPath,
  foundRows,
  isFolderRow,
  openFolder,
  rowBlocks,
  sidebarRows,
  type SidebarFolder,
} from "../utils/sidebarFolders";

type SidebarPlaylistEntry = {
  id: string;
  name: string;
  kind: string;
  link: { to: string };
  playback: PlaybackControl | null;
  takesTracks: boolean;
};

const SONG_DROP_LABELS = { add: "Add here", move: "Move here" };

type OnMenu = (target: SidebarMenuTarget) => void;

function SidebarPlaylistRow({
  entry,
  path,
  artworkUrl,
  depth,
  drag,
  canDrag,
  iconsOnly,
  onTooltip,
  onMenu,
  onVisit,
  addTracks,
}: {
  addTracks: AddTracks | null;
  entry: SidebarPlaylistEntry;
  path: string | undefined;
  artworkUrl: string;
  depth: number;
  drag: SidebarDragState;
  canDrag: boolean;
  iconsOnly: boolean;
  onTooltip: ((event: SyntheticEvent<HTMLElement>) => void) | undefined;
  onMenu: OnMenu;
  onVisit: () => void;
}) {
  const { pathname } = useLocation();
  const { attributes, listeners, ref, setActivatorNodeRef, className, style } = useSidebarRowDrag(
    entry.id,
    depth,
    drag,
    !canDrag,
  );
  const link = useRef<HTMLAnchorElement>(null);
  const active = pathname === entry.link.to;

  const [songDrop, setSongDrop] = useState<"add" | "move" | null>(null);

  function dropFor(event: DragEvent) {
    const target = entry.takesTracks
      ? playlistDropFor(event.dataTransfer.types, entry.id, addTracks, event.shiftKey)
      : null;
    if (target) {
      event.preventDefault();
      event.dataTransfer.dropEffect = target.moves ? "move" : "copy";
    }
    return target;
  }

  function openMenuFromMouse(event: MouseEvent) {
    const { nativeEvent } = event;
    if (nativeEvent instanceof PointerEvent && ["touch", "pen"].includes(nativeEvent.pointerType)) {
      return;
    }
    if (!link.current) return;
    event.preventDefault();
    onMenu({ id: entry.id, x: event.clientX, y: event.clientY, trigger: link.current });
  }

  return (
    <div
      ref={ref}
      style={style}
      className={`sidebar-link sidebar-link--${iconsOnly ? "icons" : "full"} sidebar-playlist${active ? " is-active" : ""}${className}${songDrop ? " is-drop-target" : ""}`}
      onDragOver={(event) => {
        const target = dropFor(event);
        setSongDrop(target && (target.moves ? "move" : "add"));
      }}
      onDragLeave={(event) => {
        const next = event.relatedTarget;
        if (!(next instanceof Node && event.currentTarget.contains(next))) setSongDrop(null);
      }}
      onDrop={(event) => {
        setSongDrop(null);
        void dropFor(event)?.drop();
      }}
      onMouseEnter={onTooltip}
      onFocus={onTooltip}
      onContextMenu={openMenuFromMouse}
      {...listeners}
    >
      <RouteLink
        ref={(node) => {
          link.current = node;
          setActivatorNodeRef(node);
        }}
        to={entry.link.to}
        className="card-link sidebar-playlist__link"
        aria-current={active ? "page" : undefined}
        aria-label={iconsOnly ? entry.name : undefined}
        aria-roledescription={attributes["aria-roledescription"]}
        aria-describedby={attributes["aria-describedby"]}
        draggable={false}
        onDragStart={(event) => event.preventDefault()}
        onClick={onVisit}
      >
        <PlaylistArtworkThumb
          sizes="2rem"
          artworkUrl={artworkUrl}
          name={entry.name}
          className="sidebar-playlist__art"
        />
        {iconsOnly ? (
          <span className="sidebar-tooltip">{entry.name}</span>
        ) : (
          <span className="sidebar-playlist__copy">
            <span className="sidebar-link__label">{entry.name}</span>
            <small>{songDrop ? SONG_DROP_LABELS[songDrop] : path || entry.kind}</small>
          </span>
        )}
      </RouteLink>
      <CatalogPlaybackButton
        name={entry.name}
        playback={entry.playback}
        className="sidebar-playlist__play"
      />
    </div>
  );
}

const SEARCH_FROM = 8;
const HIDDEN: ReadonlySet<string> = new Set();

function useOpenFolders(folders: SidebarFolder[], iconsOnly: boolean) {
  const place = useLocation();
  const around = folderAround(folders, place);
  const path = useMemo(
    () => new Set(folderPath(folders, around).map(({ name }) => name)),
    [folders, around],
  );
  const [sprung, setSprung] = useState(HIDDEN);
  const [shut, setShut] = useState<{ around: string | null; name: string } | null>(null);
  const [held, setHeld] = useState<string | null>(null);
  const springOpen = useCallback(
    (name: string) => setSprung((current) => new Set(current).add(name)),
    [],
  );
  useEffect(() => {
    if (sprung.size === 0) return undefined;
    const close = () => setSprung(HIDDEN);
    window.addEventListener("dragend", close);
    return () => window.removeEventListener("dragend", close);
  }, [sprung]);

  const closed = new Set(iconsOnly ? folders.map(({ name }) => name) : []);
  if (held !== null) closed.add(held);
  // Someone can close the folder they are in. It opens again once they go somewhere else.
  if (shut?.around === around && !sprung.has(shut.name)) closed.add(shut.name);
  return {
    path,
    opened: new Set([...path, ...sprung]),
    closed,
    springOpen,
    shut: (name: string | null) => setShut(name === null ? null : { around, name }),
    hold: (name: string | null) => {
      setHeld(name);
      if (name === null) setSprung(HIDDEN);
    },
  };
}

export default function SidebarSortablePlaylists({
  status,
  order,
  iconsOnly,
  onTooltip,
  onReorder,
  folders,
  canNest,
  folderControls,
  onMenu,
}: {
  status: PlaylistStatus;
  order: string[];
  iconsOnly: boolean;
  onTooltip?: (event: SyntheticEvent<HTMLElement>) => void;
  onReorder: (ids: string[], folders?: SidebarFolder[]) => void;
  folders: SidebarFolder[];
  canNest: boolean;
  folderControls: Omit<SidebarFolderControls, "folders" | "onSpringOpen" | "onToggle">;
  onMenu: OnMenu;
}) {
  const touch = useTouchControls();
  const navigate = useNavigate();
  const { onBulkAddToPlaylist } = useTrackSaveActions();
  const { artworkUrlFor } = usePlaylistArtwork();
  const playback = useCatalogPlayback();
  const playbackFor = iconsOnly || touch ? () => null : playback;
  const { user } = useAuth();
  const shown = shownFolder(useLocation());
  const [query, setQuery] = useState("");
  const isListed = ({ ownerUserId, members }: Pick<StaticPlaylist, "ownerUserId" | "members">) =>
    isOwnOrShared(
      user?.id,
      ownerUserId,
      members?.map(({ id }) => id),
    );
  const entries = applyCustomOrder(
    [
      ...status.staticPlaylists.filter(isListed).map((playlist) => ({
        id: playlist.id,
        kind: playlist.importSource?.provider === "smart" ? "Smart playlist" : "Playlist",
        takesTracks:
          playlist.importSource?.provider !== "smart" &&
          playlist.importSource?.syncEnabled !== true,
        ...libraryPlaylistMenu({
          playlist,
          stats: status.staticPlaylistStats[playlist.id],
          playbackFor,
        }),
      })),
      ...status.flows.filter(isListed).map((flow) => ({
        id: flow.id,
        kind: "Flow",
        takesTracks: false,
        ...flowMenu({ flow, stats: status.flowStats[flow.id], playbackFor }),
      })),
    ],
    order,
  );

  const { path, opened, closed, springOpen, shut, hold } = useOpenFolders(folders, iconsOnly);
  const searchable = !iconsOnly && folders.length + entries.length >= SEARCH_FROM;
  const searching = searchable && query.trim() !== "";
  const rows = searching
    ? foundRows(entries, folders, query)
    : sidebarRows(entries, folders, { opened, closed });
  const hrefOf = (row: (typeof rows)[number]) =>
    isFolderRow(row) ? folderHref(row.name) : row.entry.link.to;

  const controls: SidebarFolderControls = {
    ...folderControls,
    folders,
    onSpringOpen: springOpen,
    onVisit: (name) => {
      setQuery("");
      shut(null);
      folderControls.onVisit(name);
    },
    onToggle: ({ name, open, folder }) => {
      shut(open ? name : null);
      if (!open) onReorder(order, openFolder(folders, name));
      else if (!folder.collapsed)
        onReorder(
          order,
          folders.map((entry) => (entry === folder ? { ...entry, collapsed: true } : entry)),
        );
    },
  };

  const renderRow = (row: (typeof rows)[number], drag: SidebarDragState) =>
    isFolderRow(row) ? (
      <SidebarFolderRow
        key={row.id}
        row={row}
        active={row.name === shown}
        around={path.has(row.name)}
        drag={drag}
        canDrag={canNest && !searching}
        iconsOnly={iconsOnly}
        onTooltip={onTooltip}
        controls={controls}
      />
    ) : (
      <SidebarPlaylistRow
        key={row.id}
        entry={row.entry}
        path={row.path}
        depth={row.depth}
        drag={drag}
        canDrag={!searching}
        artworkUrl={artworkUrlFor(row.id)}
        iconsOnly={iconsOnly}
        onTooltip={onTooltip}
        onMenu={onMenu}
        onVisit={() => setQuery("")}
        addTracks={onBulkAddToPlaylist ?? null}
      />
    );

  return (
    <>
      {searchable ? (
        <SearchField
          className="sidebar-playlists__search"
          label="Find a playlist or folder"
          value={query}
          onChange={setQuery}
          onKeyDown={(event) => {
            if (event.key === "Escape") setQuery("");
            const [first] = rows;
            if (event.key !== "Enter" || !searching || !first) return;
            setQuery("");
            void navigate(hrefOf(first));
          }}
        />
      ) : null}
      <div className="sidebar-playlists__list">
        {searching && rows.length === 0 ? (
          <p className="sidebar-playlists__none">Nothing matches “{query.trim()}”</p>
        ) : null}
        <SidebarDragList
          rows={rows}
          onDrag={(id) => {
            const row = rows.find((entry) => entry.id === id);
            hold(row && isFolderRow(row) ? row.name : null);
          }}
          onDrop={(id, drop) => {
            const ids = entries.map((entry) => entry.id);
            const next = applySidebarDrop(rows, id, drop, ids, folders);
            if (next.ids !== ids) onReorder(next.ids, next.folders);
            else if (next.folders !== folders) onReorder(order, next.folders);
          }}
        >
          {(drag) =>
            rowBlocks(rows).map((block) => {
              const [head] = block;
              if (!head || !isFolderRow(head)) return block.map((row) => renderRow(row, drag));
              return (
                <div
                  key={head.id}
                  className={`sidebar-block${head.open ? " is-open" : ""}`}
                  style={folderTint(head.color)}
                >
                  {block.map((row) => renderRow(row, drag))}
                </div>
              );
            })
          }
        </SidebarDragList>
      </div>
    </>
  );
}
