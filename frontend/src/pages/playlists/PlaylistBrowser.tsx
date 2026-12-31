import { useEffect, useRef, useState, type ReactNode } from "react";
import { LibraryItemMenu, type LibraryMenuItem } from "../../components/LibraryItemMenu";
import { SearchField } from "../../components/SearchField";
import { Check, Folder } from "../../components/icons";
import { folderDragProps } from "../../hooks/useFolderDrop.ts";
import { useTouchControls } from "../../hooks/useMediaQuery";
import { searchGroups, type PlaylistGroup } from "../../utils/sidebarFolders";
import { FolderTile, type FolderControls } from "./PlaylistFolders";
import "./PlaylistBrowser.css";

type Entry = { id: string; name: string };

function useSelection(visible: string[]) {
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null);
  const anchor = useRef<string | null>(null);
  const picking = picked !== null;
  const stop = () => setPicked(null);

  useEffect(() => {
    if (!picking) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      const inPopup =
        event.target instanceof Element && event.target.closest("[role=menu], [role=dialog]");
      if (event.key === "Escape" && !event.defaultPrevented && !inPopup) stop();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [picking]);

  return {
    picking,
    ids: visible.filter((id) => picked?.has(id)),
    start: () => setPicked(new Set()),
    stop,
    pickAll: () => setPicked(new Set(visible)),
    toggle: (id: string, range: boolean) => {
      const from = range && anchor.current !== null ? visible.indexOf(anchor.current) : -1;
      const to = visible.indexOf(id);
      const next = new Set(picked);
      if (from >= 0) {
        const between = visible.slice(Math.min(from, to), Math.max(from, to) + 1);
        for (const other of between) next.add(other);
      } else if (!next.delete(id)) next.add(id);
      anchor.current = id;
      setPicked(next);
    },
  };
}

function SelectionBar({
  count,
  total,
  targets,
  onPickAll,
  onStop,
}: {
  count: number;
  total: number;
  targets: LibraryMenuItem[];
  onPickAll: () => void;
  onStop: () => void;
}) {
  return (
    <div className="playlist-selection" role="toolbar" aria-label="Selected playlists">
      <strong role="status">{count === 0 ? "Pick playlists" : `${count} selected`}</strong>
      {count < total ? (
        <button type="button" className="btn btn-ghost" onClick={onPickAll}>
          Select all
        </button>
      ) : null}
      <LibraryItemMenu
        label="Selected playlists"
        triggerLabel="Move to folder"
        triggerText="Move to folder"
        triggerIcon={<Folder aria-hidden="true" />}
        triggerClassName="btn btn-primary"
        menuLabel="Move to folder"
        contextMenu={false}
        disabled={count === 0}
        items={targets}
      />
      <button type="button" className="btn btn-ghost" onClick={onStop}>
        Done
      </button>
    </div>
  );
}

function PlaylistItem({
  entry,
  selected,
  picking,
  selection,
  canOrganize,
  onPick,
  children,
}: {
  entry: Entry;
  selected: boolean;
  picking: boolean;
  selection: string[];
  canOrganize: boolean;
  onPick: (id: string, range: boolean) => void;
  children: ReactNode;
}) {
  const touch = useTouchControls();
  const dragged = selected ? selection : [entry.id];
  const label = dragged.length === 1 ? entry.name : `${dragged.length} playlists`;
  return (
    <div
      role="listitem"
      className={`playlist-item${selected ? " is-selected" : ""}${picking ? " is-picking" : ""}`}
      {...folderDragProps(canOrganize && !touch, { ids: dragged, names: [] }, label)}
    >
      {children}
      {canOrganize ? (
        <button
          type="button"
          role="checkbox"
          aria-checked={selected}
          aria-label={`Select ${entry.name}`}
          className="playlist-item__pick"
          onClick={(event) => onPick(entry.id, event.shiftKey)}
        >
          <Check aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

function FolderTiles<T>({
  groups,
  controls,
}: {
  groups: { group: PlaylistGroup<T>; path: string }[];
  controls: FolderControls;
}) {
  if (groups.length === 0) return null;
  return (
    <div className="folder-tiles" role="list" aria-label="Folders">
      {groups.map(({ group, path }) => (
        <div key={group.folder.name} role="listitem">
          <FolderTile group={group} path={path} controls={controls} />
        </div>
      ))}
    </div>
  );
}

function NothingShown({ query, empty }: { query: string; empty: ReactNode }) {
  if (!query) return empty;
  return (
    <div className="native-library-state">
      <strong>Nothing matches “{query}”</strong>
    </div>
  );
}

export function PlaylistBrowser<T extends Entry>({
  scope,
  searchLabel,
  itemsTitle,
  canOrganize,
  controls,
  sorting,
  moveTargets,
  renderCard,
  empty,
}: {
  scope: { groups: PlaylistGroup<T>[]; loose: T[] };
  searchLabel: string;
  itemsTitle: string;
  canOrganize: boolean;
  controls: FolderControls;
  sorting: ReactNode;
  moveTargets: (ids: string[]) => LibraryMenuItem[];
  renderCard: (entry: T, path: string) => ReactNode;
  empty: ReactNode;
}) {
  const [query, setQuery] = useState("");
  const searching = query.trim() !== "";
  const shown = searching
    ? searchGroups(scope, query)
    : {
        groups: scope.groups.map((group) => ({ group, path: "" })),
        items: scope.loose.map((entry) => ({ entry, path: "" })),
      };
  const { picking, ids, start, stop, pickAll, toggle } = useSelection(
    shown.items.map(({ entry }) => entry.id),
  );
  const isEmpty = shown.groups.length === 0 && shown.items.length === 0;

  return (
    <>
      <div className="native-library-toolbar playlist-toolbar">
        <SearchField value={query} label={searchLabel} onChange={setQuery} />
        {sorting}
        {canOrganize && shown.items.length > 0 ? (
          <button
            type="button"
            className="btn btn-ghost playlist-toolbar__select"
            aria-pressed={picking}
            onClick={picking ? stop : start}
          >
            Select
          </button>
        ) : null}
      </div>
      <FolderTiles groups={shown.groups} controls={controls} />
      {shown.items.length > 0 ? (
        <section aria-label={itemsTitle}>
          {shown.groups.length > 0 ? (
            <h2 className="playlist-section__title">
              {itemsTitle} <small>{shown.items.length}</small>
            </h2>
          ) : null}
          <div className="native-library-grid" role="list" aria-label={itemsTitle}>
            {shown.items.map(({ entry, path }) => (
              <PlaylistItem
                key={entry.id}
                entry={entry}
                selected={ids.includes(entry.id)}
                picking={picking}
                selection={ids}
                canOrganize={canOrganize}
                onPick={toggle}
              >
                {renderCard(entry, path)}
              </PlaylistItem>
            ))}
          </div>
        </section>
      ) : null}
      {isEmpty ? <NothingShown query={query.trim()} empty={empty} /> : null}
      {picking ? (
        <SelectionBar
          count={ids.length}
          total={shown.items.length}
          targets={moveTargets(ids)}
          onPickAll={pickAll}
          onStop={stop}
        />
      ) : null}
    </>
  );
}
