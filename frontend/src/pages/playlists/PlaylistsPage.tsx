import { GUEST } from "../../utils/server.ts";
import { usePlaylistFolders } from "../../hooks/usePlaylistFolders.tsx";
import { usePlaylistArtwork } from "../../hooks/usePlaylistArtwork.ts";
import { lazy, Suspense, useEffect, useState, type ComponentProps } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import {
  ArrowDownAZ,
  ArrowUpZA,
  ListMusic,
  MoreVertical,
  Plus,
  Upload,
} from "../../components/icons";
import { PlaylistBrowser } from "./PlaylistBrowser";
import { FolderHeader } from "./PlaylistFolders";
import RouteLink from "../../components/RouteLink";
import { Select } from "../../components/Select";
import TooltipButton from "../../components/TooltipButton";
import { SkeletonLibraryGrid, SkeletonStatus } from "../../components/Skeletons";
import { LibraryItemMenu, type LibraryMenuItem } from "../../components/LibraryItemMenu";
import { useAuth } from "../../contexts/AuthContext";
import { useToast } from "../../contexts/ToastContext";
import { usePlaylistCreation } from "../../hooks/usePlaylistCreation";
import { useDocumentTitle } from "../../hooks/useDocumentTitle";
import { usePluginActions } from "../../hooks/usePluginActions.ts";
import { FlowPlaylistCard, LibraryPlaylistCard } from "../../components/PlaylistCard";
import { useCatalogPlayback } from "../../hooks/useCatalogPlayback";
import {
  getStaticPlaylistTrackCount,
  type Flow,
  type StaticPlaylist,
} from "../../utils/playlistStats";
import { folderTint } from "../../utils/folderTint.ts";
import { findGroup, moveToFolder, playlistGroups } from "../../utils/sidebarFolders";
import { formatTrackTotal } from "./playlistPageUtils";
import { usePlaylistStatus } from "./usePlaylistStatus";
import { useHiddenPlaylistTracks } from "../../contexts/PlaylistBulkActions.ts";
import { folderHref, playlistPath } from "../../navigation/playlistPaths";
import { routeStateOf } from "../../navigation/routeState.ts";
import {
  PLAYLIST_SORT_OPTIONS,
  readPlaylistSort,
  sortPlaylists,
  type PlaylistSort,
} from "../../utils/playlistOrder.ts";
import { readLibraryChoice, rememberLibraryChoice } from "../../utils/libraryViewQuery.ts";

type ImportRequest = Pick<ComponentProps<typeof PlaylistImportModal>, "initialShareUrl">;

type PageEntry =
  | { id: string; name: string; playlist: StaticPlaylist }
  | (Flow & { playlist?: never });

const PlaylistImportModal = lazy(() =>
  import("./import/PlaylistImportModal.tsx").then((m) => ({ default: m.PlaylistImportModal })),
);

function usePlaylistSort(userId: number | undefined) {
  const [searchParams, setSearchParams] = useSearchParams();
  const { sort, direction } = readPlaylistSort(
    searchParams,
    readLibraryChoice(userId, "sort", "playlists"),
  );
  const change = (next: { sort: PlaylistSort; dir?: "asc" | "desc" }) => {
    rememberLibraryChoice(userId, "sort", "playlists", `${next.sort}:${next.dir ?? ""}`);
    setSearchParams(
      (params) => {
        params.set("sort", next.sort);
        if (next.dir) params.set("dir", next.dir);
        else params.delete("dir");
        return params;
      },
      { replace: true },
    );
  };
  return { sort, direction, change };
}

function PlaylistSorting({ sort, direction, change }: ReturnType<typeof usePlaylistSort>) {
  const ascending = direction === "asc";
  return (
    <>
      <div className="native-library-sort">
        <Select
          className=""
          value={sort}
          onChange={(value) => change({ sort: value })}
          aria-label="Sort playlists"
          options={PLAYLIST_SORT_OPTIONS}
        />
      </div>
      <span className="native-library-toolbar-divider" aria-hidden="true" />
      <TooltipButton
        className="native-library-icon-button"
        onClick={() => change({ sort, dir: ascending ? "desc" : "asc" })}
        label={ascending ? "Descending" : "Ascending"}
        aria-label={ascending ? "Sort descending" : "Sort ascending"}
      >
        {ascending ? <ArrowDownAZ aria-hidden="true" /> : <ArrowUpZA aria-hidden="true" />}
      </TooltipButton>
    </>
  );
}

function NoPlaylists({
  items,
  onImport,
}: {
  items: ReturnType<typeof usePlaylistCreation>["items"];
  onImport: () => void;
}) {
  return (
    <div className="native-library-state">
      <strong>No playlists yet</strong>
      <span>{GUEST ? "Playlists are saved in this browser." : "Create or import a playlist."}</span>
      <div className="playlists-page__empty-actions">
        {items.map(({ id, label, icon: Icon, onSelect }) => (
          <button
            key={id}
            type="button"
            className={id === "new" ? "btn btn-primary" : "btn btn-secondary"}
            onClick={onSelect}
          >
            <Icon aria-hidden="true" />
            {label}
          </button>
        ))}
        {!GUEST && (
          <button type="button" className="btn btn-secondary" onClick={onImport}>
            <Upload aria-hidden="true" />
            Import playlist
          </button>
        )}
      </div>
    </div>
  );
}

function EmptyFolder({ onAdd }: { onAdd: () => void }) {
  return (
    <div className="native-library-state">
      <strong>This folder is empty</strong>
      <span>Pick playlists to put inside, or drag them here from the sidebar.</span>
      <button type="button" className="btn btn-primary" onClick={onAdd}>
        Add playlists
      </button>
    </div>
  );
}

function describePlaylist(
  playlist: StaticPlaylist,
  tracks: number,
  user: ReturnType<typeof useAuth>["user"],
) {
  const owner = playlist.ownerUsername;
  const showOwner = owner && (user?.role === "admin" || owner !== user?.username);
  return [
    showOwner && owner,
    playlist.importSource?.provider === "smart" && "Smart playlist",
    formatTrackTotal(Math.max(0, tracks)),
  ]
    .filter(Boolean)
    .join(" · ");
}

function useImportRequest() {
  const navigate = useNavigate();
  const location: { pathname: string; state: unknown } = useLocation();
  const { pathname, state } = location;
  const [importRequest, setImportRequest] = useState<ImportRequest | null>(null);
  const [handledRouteState, setHandledRouteState] = useState<unknown>(null);
  const { openImport, shareUrl } = routeStateOf(state);
  if (!GUEST && openImport && handledRouteState !== state) {
    setHandledRouteState(state);
    setImportRequest(typeof shareUrl === "string" ? { initialShareUrl: shareUrl } : {});
  }

  useEffect(() => {
    if (!openImport) return;
    navigate(pathname, { replace: true, state: {} });
  }, [pathname, openImport, navigate]);

  return [importRequest, setImportRequest] as const;
}

function PlaylistsPending({ loading, onRetry }: { loading: boolean; onRetry: () => void }) {
  return loading ? (
    <SkeletonStatus label="Loading playlists">
      <SkeletonLibraryGrid kind="playlist" count={8} />
    </SkeletonStatus>
  ) : (
    <div className="native-library-state" role="alert">
      <strong>Could not load playlists.</strong>
      <button type="button" className="native-library-state__action" onClick={onRetry}>
        Retry
      </button>
    </div>
  );
}

function PlaylistsHeader({ items }: { items: LibraryMenuItem[] }) {
  return (
    <header className="native-library-header">
      <div className="native-library-title-row">
        <div className="native-library-title">
          <h1 className="page-title">Playlists</h1>
        </div>
        <div className="native-library-header-actions">
          <LibraryItemMenu
            label="Playlist"
            triggerLabel="Create playlist"
            contextMenu={false}
            triggerIcon={
              <>
                <Plus aria-hidden="true" />
                <MoreVertical aria-hidden="true" />
              </>
            }
            menuLabel="Create playlist"
            items={items}
          />
        </div>
      </div>
    </header>
  );
}

export default function PlaylistsPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { user } = useAuth();
  const { showSuccess, showError } = useToast();
  const pluginActions = usePluginActions()("playlists", {});
  const { status, loading, error, fetchStatus, getPlaylistStats, staticPlaylists, flows } =
    usePlaylistStatus();
  const hiddenTracks = useHiddenPlaylistTracks();
  const playbackFor = useCatalogPlayback();
  const { artworkUrlFor } = usePlaylistArtwork();
  const [importRequest, setImportRequest] = useImportRequest();
  const sorting = usePlaylistSort(user?.id);
  const sortedPlaylists = sortPlaylists(staticPlaylists, sorting.sort, sorting.direction);

  const {
    folders,
    isLoading: foldersLoading,
    saveFolders,
    canGroup,
    canNest,
    move,
    moveTargets,
    moveItem,
    folderItems,
    editFolder,
    removeFolder,
    createItems,
    editor,
  } = usePlaylistFolders(status);
  const folderName = searchParams.get("folder");
  const entries: PageEntry[] = [
    ...sortedPlaylists.map((playlist) => ({ id: playlist.id, name: playlist.name, playlist })),
    ...flows.filter(({ id }) => folders.some((folder) => folder.ids.includes(id))),
  ];
  const grouped = playlistGroups(entries, folders);
  const group = folderName === null ? null : findGroup(grouped.groups, folderName);
  useDocumentTitle(group?.folder.name ?? "Playlists");

  const creation = usePlaylistCreation((id) => {
    if (group) saveFolders(moveToFolder(folders, [id], group.folder.name));
    void navigate(playlistPath(id), { state: { created: true } });
  });

  const trackTotal = (playlist: StaticPlaylist) =>
    getStaticPlaylistTrackCount(playlist, getPlaylistStats(playlist.id)) -
    (hiddenTracks.get(playlist.id)?.size ?? 0);

  const renderCard = (entry: PageEntry, path: string) =>
    entry.playlist ? (
      <LibraryPlaylistCard
        playlist={entry.playlist}
        move={moveItem(entry.id)}
        stats={getPlaylistStats(entry.id)}
        playbackFor={playbackFor}
        artworkUrl={artworkUrlFor(entry.id)}
        detail={path || describePlaylist(entry.playlist, trackTotal(entry.playlist), user)}
      />
    ) : (
      <FlowPlaylistCard
        flow={entry}
        stats={status?.flowStats[entry.id]}
        playbackFor={playbackFor}
        artworkUrl={artworkUrlFor(entry.id)}
      />
    );

  const controls = {
    folders,
    params: searchParams,
    canNest,
    items: folderItems,
    onMove: move,
    onEdit: editFolder,
    onDelete: removeFolder,
  };

  const renderContent = () => {
    if (!status && (loading || error)) {
      return <PlaylistsPending loading={loading} onRetry={() => void fetchStatus()} />;
    }
    if (staticPlaylists.length === 0 && folders.length === 0) {
      return <NoPlaylists items={creation.items} onImport={() => setImportRequest({})} />;
    }
    if (folderName !== null && !group) {
      return foldersLoading ? null : (
        <div className="native-library-state">
          <strong>This folder isn’t here anymore</strong>
          <RouteLink to={folderHref(null, searchParams)} className="native-library-state__action">
            All playlists
          </RouteLink>
        </div>
      );
    }
    const view = group
      ? {
          scope: { groups: group.groups, loose: group.items },
          searchLabel: `Search ${group.folder.name}`,
          itemsTitle: "In this folder",
          empty: <EmptyFolder onAdd={() => editFolder(group.folder)} />,
        }
      : {
          scope: grouped,
          searchLabel: "Search playlists and folders",
          itemsTitle: "Not in a folder",
          empty: null,
        };
    return (
      <PlaylistBrowser
        key={folderName}
        {...view}
        canOrganize={canGroup}
        controls={controls}
        sorting={<PlaylistSorting {...sorting} />}
        moveTargets={moveTargets}
        renderCard={renderCard}
      />
    );
  };

  const header = group ? (
    <FolderHeader
      group={group}
      controls={controls}
      createItems={[
        {
          id: "add",
          label: "Playlists you have…",
          icon: ListMusic,
          closeBeforeSelect: true,
          onSelect: () => editFolder(group.folder),
        },
        ...creation.items,
        ...folderItems(group.folder).filter(({ id }) => id === "new-folder"),
      ]}
    />
  ) : (
    <PlaylistsHeader
      items={[
        ...creation.items,
        ...(GUEST
          ? []
          : [
              {
                id: "import",
                label: "Import playlist",
                icon: Upload,
                onSelect: () => setImportRequest({}),
              },
            ]),
        ...createItems,
        ...pluginActions,
      ]}
    />
  );

  return (
    <div
      className={`library-page native-library-page playlist-page playlists-page${group ? " collection-page folder-page" : ""}`}
      style={folderTint(group?.color ?? null)}
    >
      {header}
      <div className="native-library-content">{renderContent()}</div>
      {creation.dialog}
      {editor}
      {importRequest ? (
        <Suspense fallback={null}>
          <PlaylistImportModal
            {...importRequest}
            onClose={() => setImportRequest(null)}
            onImported={fetchStatus}
            showError={showError}
            showSuccess={showSuccess}
            existingPlaylistNames={staticPlaylists.map((playlist) => playlist.name)}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
