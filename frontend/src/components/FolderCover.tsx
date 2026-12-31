import type { FolderColor } from "../../../lib/folderColors.ts";
import { usePlaylistArtwork } from "../hooks/usePlaylistArtwork.ts";
import { folderTint } from "../utils/folderTint.ts";
import { Folder } from "./icons";
import { PlaylistArtworkThumb } from "./PlaylistArtworkThumb.tsx";
import "./FolderCover.css";

/** Up to four covers from inside the folder, framed in the folder's color. */
export function FolderCover({
  covers,
  color,
  sizes,
  className = "",
}: {
  covers: string[];
  color: FolderColor | null;
  sizes: string;
  className?: string;
}) {
  const { artworkUrlFor } = usePlaylistArtwork();
  return (
    <div
      className={`folder-cover${className ? ` ${className}` : ""}`}
      data-covers={covers.length}
      style={folderTint(color)}
      aria-hidden="true"
    >
      {covers.length === 0 ? <Folder /> : null}
      {covers.map((id) => (
        <PlaylistArtworkThumb key={id} artworkUrl={artworkUrlFor(id)} sizes={sizes} />
      ))}
    </div>
  );
}
