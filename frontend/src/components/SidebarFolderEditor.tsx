import { useId, useRef, useState } from "react";
import { FOLDER_COLORS, type FolderColor } from "../../../lib/folderColors.ts";
import { folderTint } from "../utils/folderTint.ts";
import type { PlaylistStatus } from "../utils/playlistStats";
import { saveFolder, type SidebarFolder } from "../utils/sidebarFolders";
import { ModalShell } from "./PlaylistModals";

function FolderColors({
  color,
  noneLabel,
  onChange,
}: {
  color: FolderColor | null;
  noneLabel: string;
  onChange: (color: FolderColor | null) => void;
}) {
  const name = useId();
  return (
    <fieldset className="folder-colors">
      <legend className="playlist-field__label">Color</legend>
      {[null, ...FOLDER_COLORS].map((choice) => (
        <input
          key={choice ?? "none"}
          type="radio"
          name={name}
          className={`folder-colors__swatch${choice ? "" : " is-none"}`}
          style={folderTint(choice)}
          aria-label={choice ?? noneLabel}
          checked={color === choice}
          onChange={() => onChange(choice)}
        />
      ))}
    </fieldset>
  );
}

function FolderContents({
  status,
  folders,
  picked,
  onChange,
}: {
  status: PlaylistStatus;
  folders: SidebarFolder[];
  picked: ReadonlySet<string>;
  onChange: (picked: ReadonlySet<string>) => void;
}) {
  const searchId = useId();
  const [filter, setFilter] = useState("");
  const holders = new Map(folders.flatMap(({ name, ids }) => ids.map((id) => [id, name])));
  const choices = [
    ...status.staticPlaylists.map((p) => ({ ...p, kind: "Playlist" })),
    ...status.flows.map((f) => ({ ...f, kind: "Flow" })),
  ];
  const matches = choices.filter((item) =>
    item.name.toLowerCase().includes(filter.trim().toLowerCase()),
  );
  if (choices.length === 0) return null;
  return (
    <div>
      <label className="playlist-field__label" htmlFor={searchId}>
        Playlists and Flows · {picked.size} selected
      </label>
      <input
        type="search"
        className="input"
        id={searchId}
        placeholder="Filter playlists and Flows"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      />
      <div className="sidebar-folder-choices">
        {matches.length === 0 ? (
          <p className="playlist-modal__description">No matching playlists or Flows</p>
        ) : null}
        {matches.map((item) => (
          <label key={item.id} className="sidebar-folder-choice">
            <input
              type="checkbox"
              checked={picked.has(item.id)}
              onChange={(e) => {
                const next = new Set(picked);
                if (e.target.checked) next.add(item.id);
                else next.delete(item.id);
                onChange(next);
              }}
            />
            <span className="sidebar-playlist__copy">
              <span className="sidebar-link__label">{item.name}</span>
              <small>
                {item.kind}
                {holders.has(item.id) ? " · " + holders.get(item.id) : ""}
              </small>
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}

export default function SidebarFolderEditor({
  draft,
  folders,
  status,
  canColor,
  onSave,
  onClose,
}: {
  draft: SidebarFolder;
  folders: SidebarFolder[];
  status: PlaylistStatus;
  canColor: boolean;
  onSave: (folders: SidebarFolder[], name: string) => void;
  onClose: () => void;
}) {
  const nameRef = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const [name, setName] = useState(draft.name);
  const [color, setColor] = useState(draft.color ?? null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set(draft.ids));
  const trimmed = name.trim();
  const duplicate = folders.some(
    (f) => f.name !== draft.name && f.name.toLowerCase() === trimmed.toLowerCase(),
  );
  const save = () => {
    if (!trimmed || duplicate) return;
    const saved = { ...draft, name: trimmed, color, ids: [...picked] };
    onSave(saveFolder(folders, draft.name, saved), trimmed);
    onClose();
  };
  const newTitle = draft.parent ? `New folder in “${draft.parent}”` : "New folder";
  const title = draft.name ? "Edit folder" : newTitle;
  return (
    <ModalShell
      open
      title={title}
      className="playlist-modal--create"
      initialFocusRef={nameRef}
      onClose={onClose}
      description="Only you see this folder. Selecting an item moves it here from its current folder."
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!trimmed || duplicate}
            onClick={save}
          >
            {draft.name ? "Save" : "Create"}
          </button>
        </>
      }
    >
      <div className="playlist-modal__fields">
        <div>
          <label className="playlist-field__label" htmlFor={inputId}>
            Folder name
          </label>
          <input
            ref={nameRef}
            className="input input--tall"
            id={inputId}
            value={name}
            maxLength={80}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
              // Focus returns to the menu button on save; the same key press must not click it.
              e.preventDefault();
              save();
            }}
          />
          {duplicate ? (
            <p className="artist-error-text">You already have a folder with this name.</p>
          ) : null}
        </div>
        {canColor ? (
          <FolderColors
            color={color}
            noneLabel={draft.parent ? "Same as the outer folder" : "No color"}
            onChange={setColor}
          />
        ) : null}
        <FolderContents
          status={status}
          folders={folders.filter((folder) => folder.name !== draft.name)}
          picked={picked}
          onChange={setPicked}
        />
      </div>
    </ModalShell>
  );
}
