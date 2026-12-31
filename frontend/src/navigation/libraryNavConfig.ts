export const LIBRARY_VIEWS = [
  { id: "tracks", label: "Tracks", path: "/library/tracks" },
  { id: "albums", label: "Albums", path: "/library/albums" },
  { id: "artists", label: "Artists", path: "/library/artists" },
  { id: "genres", label: "Genres", path: "/library/genres" },
  { id: "home", label: "Overview", path: "/library/home" },
] as const;

export type LibraryViewId = (typeof LIBRARY_VIEWS)[number]["id"];

export const DEFAULT_LIBRARY_VIEW: LibraryViewId = "tracks";
