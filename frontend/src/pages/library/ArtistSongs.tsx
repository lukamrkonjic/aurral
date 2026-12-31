import { useState, type ReactNode } from "react";
import RouteLink from "../../components/RouteLink";
import { useAuth } from "../../contexts/AuthContext";
import { readLibraryChoice, rememberLibraryChoice } from "../../utils/libraryViewQuery.ts";
import type { LibraryPageTrack } from "./libraryShared.tsx";

const FIRST_SONGS = 10;

export function ArtistSongs({
  tracks,
  total,
  allPath,
  highlight,
  renderList,
}: {
  tracks: LibraryPageTrack[];
  total: number;
  allPath: string;
  highlight: string | null;
  renderList: (tracks: LibraryPageTrack[]) => ReactNode;
}) {
  const { user } = useAuth();
  const [expanded, setExpanded] = useState(
    () => readLibraryChoice(user?.id, "view", "artist-songs") === "all",
  );
  const linked = tracks.findIndex((track) => String(track.id) === highlight);
  const open = expanded || linked >= FIRST_SONGS;
  const collapsible = tracks.length > FIRST_SONGS;
  const toggle = () => {
    setExpanded(!open);
    rememberLibraryChoice(user?.id, "view", "artist-songs", open ? "first" : "all");
  };
  return (
    <>
      {renderList(open ? tracks : tracks.slice(0, FIRST_SONGS))}
      {collapsible ? (
        <div className="artist-songs__more">
          <button type="button" className="btn btn-secondary" aria-expanded={open} onClick={toggle}>
            {open ? "Show fewer" : `Show all ${tracks.length.toLocaleString()} songs`}
          </button>
          {open && total > tracks.length ? (
            <RouteLink to={allPath} className="btn btn-ghost">
              {`Open all ${total.toLocaleString()} in Library`}
            </RouteLink>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
