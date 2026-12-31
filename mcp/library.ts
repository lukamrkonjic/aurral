import { isRecord } from "../lib/isRecord.ts";
import { searchKey } from "../lib/searchText.ts";
import { asNumber, asRecords, asText, AurralError, request } from "./client.ts";
import { choice, namedSongs, songIds, wholeNumber, type Input, type NamedSong } from "./input.ts";

const PAGE_SIZE = 100;
const FAVORITE_IDS_PER_REQUEST = 200;
const FAVORITES_PER_REQUEST = 100;
const MATCHES_AT_ONCE = 4;

export const LIBRARY_KINDS = {
  songs: "tracks",
  albums: "albums",
  artists: "artists",
  genres: "genres",
};

export const LIBRARY_SORTS = {
  name: "name",
  artist: "artist",
  newest: "newest",
  released: "released",
  most_played: "plays",
  last_played: "played",
  liked: "favorited",
};

type Song = {
  id: number;
  title: string;
  artist: string;
  album: string;
  year: string;
  durationMs: number | null;
  genres: string[];
  liked: boolean;
};

export function clock(durationMs: number | null) {
  if (!durationMs) return "";
  const seconds = Math.round(durationMs / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export const localDay = (time: number) => {
  const date = new Date(time);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

export const joined = (...parts: string[]) => parts.filter(Boolean).join(" · ");

const songLine = (song: Song) =>
  `[${song.id}] ${joined(
    `${song.title} — ${song.artist}`,
    song.year ? `${song.album} (${song.year})` : song.album,
    clock(song.durationMs),
    song.genres.join(", "),
    song.liked ? "liked" : "",
  )}`;

const names = (value: unknown) =>
  Array.isArray(value) ? value.filter((name): name is string => typeof name === "string") : [];

const genresOf = (item: Record<string, unknown>) =>
  isRecord(item.metadata) ? names(item.metadata.genres).slice(0, 4) : [];

const byId = (value: unknown) => new Map(asRecords(value).map((item) => [asNumber(item.id), item]));

/** Files without a known date are often tagged "0000". */
function releaseYear(album: Record<string, unknown> | undefined) {
  const year = asText(album?.releaseDate).slice(0, 4);
  return Number(year) > 0 ? year : "";
}

function readSongs(page: Record<string, unknown>): Song[] {
  const albums = byId(page.albums);
  const artists = byId(page.artists);
  return asRecords(page.tracks).map((track) => {
    const album = albums.get(asNumber(asRecords(track.albums)[0]?.albumId));
    const files = asRecords(track.files);
    return {
      id: asNumber(track.id) ?? 0,
      title: asText(track.title),
      artist: asText(track.artistName) || asText(artists.get(asNumber(album?.artistId))?.name),
      album: asText(album?.title),
      year: releaseYear(album),
      durationMs: files.map((file) => asNumber(file.durationMs)).find(Boolean) ?? null,
      genres: genresOf(track),
      liked: track.userFavorite === true,
    };
  });
}

function readAlbumLines(page: Record<string, unknown>) {
  const artists = byId(page.artists);
  return asRecords(page.albums).map((album) => {
    const artist = asText(album.albumArtist) || asText(artists.get(asNumber(album.artistId))?.name);
    const songs = asNumber(album.availableTrackCount) ?? asNumber(album.trackCount);
    return `[${asNumber(album.id)}] ${joined(
      `${asText(album.title)} — ${artist}`,
      releaseYear(album),
      songs === null ? "" : `${songs} songs`,
      genresOf(album).join(", "),
      album.userFavorite === true ? "liked" : "",
    )}`;
  });
}

const readArtistLines = (page: Record<string, unknown>) =>
  asRecords(page.artists).map(
    (artist) =>
      `[${asNumber(artist.id)}] ${joined(
        asText(artist.name),
        genresOf(artist).join(", "),
        artist.userFavorite === true ? "liked" : "",
      )}`,
  );

const readGenreLines = (page: Record<string, unknown>) =>
  asRecords(page.items).map((genre) => {
    const songs = asNumber(genre.tracks);
    return joined(asText(genre.name), songs === null ? "" : `${songs} songs`);
  });

const lineReaders: Record<string, (page: Record<string, unknown>) => string[]> = {
  tracks: (page) => readSongs(page).map(songLine),
  albums: readAlbumLines,
  artists: readArtistLines,
  genres: readGenreLines,
};

async function libraryPage(query: Record<string, string | number | boolean | undefined>) {
  const page = await request("GET", "/library", {
    query: { availableOnly: true, compact: true, pageSize: PAGE_SIZE, ...query },
  });
  if (!isRecord(page)) throw new AurralError("Aurral sent a library page this tool can't read.");
  return page;
}

type LibraryKind = (typeof LIBRARY_KINDS)[keyof typeof LIBRARY_KINDS];

async function readLibraryLines(
  query: Record<string, string | number | boolean | undefined>,
  kind: LibraryKind,
  { offset, limit }: { offset: number; limit: number },
) {
  const readLines = lineReaders[kind];
  const firstPage = Math.floor(offset / PAGE_SIZE);
  const lines: string[] = [];
  let total = 0;
  for (let index = firstPage; readLines && index * PAGE_SIZE < offset + limit; index += 1) {
    // Pages come one at a time to keep the load on a small NAS low.
    const page = await libraryPage({ ...query, kind, page: index + 1 });
    total = asNumber(page.total) ?? 0;
    lines.push(...readLines(page));
    if (page.hasMore !== true) break;
  }
  const start = offset - firstPage * PAGE_SIZE;
  return { lines: lines.slice(start, start + limit), total };
}

export async function searchLibrary(input: Input) {
  const kind = choice(input, "kind", LIBRARY_KINDS, "songs");
  const sort = choice(input, "sort", LIBRARY_SORTS, "name");
  const limit = wholeNumber(input, "limit", { min: 1, max: 500, fallback: 50 });
  const offset = wholeNumber(input, "offset", { min: 0, max: 1_000_000, fallback: 0 });
  const query = {
    sort,
    direction: input.reverse === true ? "desc" : "asc",
    query: asText(input.query),
    genre: asText(input.genre),
    artistId: asNumber(input.artistId) ?? undefined,
    albumId: asNumber(input.albumId) ?? undefined,
    favorite: input.liked === true || sort === "favorited" || undefined,
  };
  const { lines, total } = await readLibraryLines(query, kind, { offset, limit });
  const label = kind === "tracks" ? "songs" : kind;
  if (!lines.length) return `No ${label} found.`;
  const end = offset + lines.length;
  const more = end < total ? ` Use offset ${end} for more.` : "";
  return `${label} ${offset + 1}-${end} of ${total}.${more}\n${lines.join("\n")}`;
}

const withoutLabels = (title: string) =>
  title
    .replace(/\s*[([][^)\]]*[)\]]/g, "")
    .replace(/\s+-\s+.*(?:remaster|version|edit|mix|live|mono|stereo).*$/i, "")
    .replace(/\s+(?:feat\.?|ft\.?|featuring)\s.*$/i, "")
    .trim();

const contains = (left: string, right: string) =>
  Boolean(left && right) && (left.includes(right) || right.includes(left));

/** Scores a library song against a wanted one. Zero means another song or another artist. */
export function matchScore(
  wanted: NamedSong,
  song: Pick<Song, "title" | "artist" | "album" | "liked">,
) {
  if (!contains(searchKey(wanted.artist), searchKey(song.artist))) return 0;
  const sameTitle = searchKey(wanted.title) === searchKey(song.title);
  const wantedBase = searchKey(withoutLabels(wanted.title));
  if (!sameTitle && (!wantedBase || wantedBase !== searchKey(withoutLabels(song.title)))) return 0;
  const sameAlbum = Boolean(wanted.album) && searchKey(wanted.album) === searchKey(song.album);
  return (sameTitle ? 4 : 2) + (sameAlbum ? 1 : 0) + (song.liked ? 0.5 : 0);
}

async function findSong(wanted: NamedSong) {
  const title = withoutLabels(wanted.title) || wanted.title;
  // An artist can be credited differently, so the title alone is the second try.
  for (const query of [`${wanted.artist} ${title}`, title]) {
    const songs = readSongs(await libraryPage({ kind: "tracks", query }));
    const [best] = songs
      .map((song) => ({ song, score: matchScore(wanted, song) }))
      .filter(({ score }) => score > 0)
      .toSorted((left, right) => right.score - left.score);
    if (best) return best;
  }
  return null;
}

export async function matchSongs(input: Input) {
  const wanted = namedSongs(input, "songs", 100);
  if (!wanted.length) throw new AurralError('"songs" needs at least one song.');
  const lines = Array.from({ length: wanted.length }, () => "");
  let found = 0;
  const queue = wanted.entries();
  const worker = async () => {
    for (const [index, song] of queue) {
      const match = await findSong(song);
      if (match) found += 1;
      const asked = `${song.title} — ${song.artist}`;
      if (!match) lines[index] = `not in the library: ${asked}`;
      else if (match.score >= 4) lines[index] = songLine(match.song);
      else lines[index] = `${songLine(match.song)} · another version of: ${asked}`;
    }
  };
  await Promise.all(Array.from({ length: MATCHES_AT_ONCE }, worker));
  return `Found ${found} of ${wanted.length} songs.\n${lines.join("\n")}`;
}

async function favoriteTargets(ids: number[]) {
  const targets = new Map<number, { favoriteId: string; liked: boolean }>();
  for (let start = 0; start < ids.length; start += FAVORITE_IDS_PER_REQUEST) {
    const part = ids.slice(start, start + FAVORITE_IDS_PER_REQUEST);
    const answer = await request("GET", "/library/favorites/tracks", {
      query: { ids: part.join(",") },
    });
    for (const id of part) {
      const entry = isRecord(answer) ? answer[String(id)] : null;
      if (isRecord(entry) && asText(entry.id)) {
        targets.set(id, { favoriteId: asText(entry.id), liked: entry.active === true });
      }
    }
  }
  return targets;
}

export async function setLiked(input: Input) {
  const ids = songIds(input, "songIds", 500);
  if (!ids.length) throw new AurralError('"songIds" needs at least one ID.');
  if (typeof input.liked !== "boolean") throw new AurralError('"liked" must be true or false.');
  const { liked } = input;
  const targets = await favoriteTargets(ids);
  const changes = [...targets.values()].filter((target) => target.liked !== liked);
  for (let start = 0; start < changes.length; start += FAVORITES_PER_REQUEST) {
    const part = changes.slice(start, start + FAVORITES_PER_REQUEST);
    await request("POST", "/library/favorites", {
      body: { ids: part.map((target) => target.favoriteId), starred: liked },
    });
  }
  const unknown = ids.filter((id) => !targets.has(id));
  return joined(
    `${liked ? "Liked" : "Unliked"} ${changes.length} songs`,
    `${targets.size - changes.length} already were`,
    unknown.length ? `not in the library: ${unknown.join(", ")}` : "",
  );
}

export async function listeningHistory(input: Input) {
  const limit = wholeNumber(input, "limit", { min: 1, max: 1000, fallback: 100 });
  const offset = wholeNumber(input, "offset", { min: 0, max: 1_000_000, fallback: 0 });
  const plays: Record<string, unknown>[] = [];
  while (plays.length < limit) {
    const size = Math.min(PAGE_SIZE, limit - plays.length);
    const answer = await request("GET", "/play-events", {
      query: { limit: size, offset: offset + plays.length },
    });
    const events = isRecord(answer) ? asRecords(answer.events) : [];
    plays.push(...events);
    if (events.length < size) break;
  }
  if (!plays.length) return "No plays found.";
  const lines = plays.map((play) => {
    const time = new Date(asNumber(play.playedAt) ?? 0);
    const minutes = `${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`;
    return `${localDay(time.getTime())} ${minutes} ${joined(
      `${asText(play.title)} — ${asText(play.artist)}`,
      asText(play.album),
    )}`;
  });
  const more = plays.length === limit ? ` Use offset ${offset + limit} for older plays.` : "";
  return `${plays.length} plays, newest first.${more}\n${lines.join("\n")}`;
}
