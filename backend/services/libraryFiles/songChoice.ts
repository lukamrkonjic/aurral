import type { SoundMatch } from "../apiClients/acoustid.ts";
import { isKnownGenre } from "../musicGenres.ts";
import { isSameLibraryName, libraryNameKey } from "../libraryMediaStore.ts";
import { withoutRemasterLabel } from "../trackMatching/titleText.ts";

const SURE_SCORE = 0.9;
const POSSIBLE_SCORE = 0.8;
const SAME_SCORE = 0.05;
const SAME_LENGTH_MS = 10_000;
const SHORTEST_PARTIAL_KEY = 4;
const SHARED_WORDS = 0.6;

const UNNAMED_TITLE =
  /^(?:(?:track|audio\s*track|song)\s*[-_#]?\s*\d+|\d{1,3}|\[?(?:unknown|untitled)(?:\s+(?:title|track))?\]?)$/iu;
const UNNAMED_ARTIST = /^\[?unknown(?:\s+artist)?\]?$/iu;
const UNSORTED_ALBUM = /^\[?(?:unknown(?:\s+album)?|singles?|misc|various|music|downloads?)\]?$/iu;

export type SongTags = {
  title: string;
  artist: string;
  recordingMbid: string;
  durationMs: number | null;
};

export type SongChoice = {
  title: string;
  artist: string;
  artistMbids: Set<string>;
  recordingMbids: Set<string>;
  score: number;
  albums: SoundMatch["albums"];
  doubts: string[];
};

export const isUnnamedTitle = (title: string) => !title || UNNAMED_TITLE.test(title);
export const isUnnamedArtist = (artist: string) => !artist || UNNAMED_ARTIST.test(artist);

// A folder of loose songs or of one genre is not an album a song belongs to.
export const isUnsortedAlbum = (title: string) =>
  !title || UNSORTED_ALBUM.test(title) || isKnownGenre(title);

const songName = (title: string) => libraryNameKey(withoutRemasterLabel(title));
const artistLine = (match: SoundMatch) => match.artists.map(({ name }) => name).join(", ");
const songId = (match: SoundMatch) =>
  `${songName(match.title)}|${libraryNameKey(match.artists[0]?.name)}`;

const holds = (whole: string, part: string) =>
  whole === part || (part.length >= SHORTEST_PARTIAL_KEY && whole.includes(part));

const titleAgrees = (tagged: string, found: string) =>
  isUnnamedTitle(tagged) || holds(songName(tagged), songName(found));

const wordsOf = (title: string) =>
  new Set(
    title
      .normalize("NFKC")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu),
  );
const numbersOf = (words: Set<string>) => [...words].filter((word) => /\d/u.test(word)).join(" ");

// "U Suck Charlie" and "You Suck Charlie" are one song when the artist and the
// sound agree. "Part 1" and "Part 2" are not.
function titleResembles(tagged: string, found: string) {
  const left = wordsOf(tagged);
  const right = wordsOf(found);
  const shared = left.intersection(right).size;
  return (
    shared > 1 &&
    shared / Math.max(left.size, right.size) >= SHARED_WORDS &&
    numbersOf(left) === numbersOf(right)
  );
}

function artistAgrees(tags: Pick<SongTags, "artist" | "title">, match: SoundMatch) {
  if (isUnnamedArtist(tags.artist)) return true;
  const tagged = libraryNameKey(tags.artist);
  const title = libraryNameKey(tags.title);
  return match.artists.some(({ name }) => {
    const found = libraryNameKey(name);
    return Boolean(found) && (holds(tagged, found) || holds(found, tagged) || holds(title, found));
  });
}

const lengthGap = (match: SoundMatch, durationMs: number | null) =>
  match.durationMs !== null && durationMs ? Math.abs(match.durationMs - durationMs) : 0;

const titleFits = (tags: SongTags, match: SoundMatch) =>
  titleAgrees(tags.title, match.title) ||
  (artistAgrees(tags, match) && titleResembles(tags.title, match.title));

function agreement(match: SoundMatch, tags: SongTags) {
  if (tags.recordingMbid && match.recordingMbid === tags.recordingMbid.toLowerCase()) return 4;
  return (titleFits(tags, match) ? 2 : 0) + (artistAgrees(tags, match) ? 1 : 0);
}

// The song a file sounds like. One sound can belong to several recordings of
// MusicBrainz, so the file's own tags decide between equally good ones, and a
// choice they do not support comes with its doubts.
export function chooseSong(matches: SoundMatch[], tags: SongTags): SongChoice | null {
  const possible = matches.filter((match) => match.score >= POSSIBLE_SCORE);
  const rightLength = possible.filter(
    (match) => lengthGap(match, tags.durationMs) <= SAME_LENGTH_MS,
  );
  const pool = rightLength.length ? rightLength : possible;
  const bestScore = Math.max(...pool.map((match) => match.score));
  const [best] = pool
    .filter((match) => match.score >= bestScore - SAME_SCORE)
    .map((match) => ({ match, agrees: agreement(match, tags) }))
    .sort(
      (left, right) =>
        right.agrees - left.agrees ||
        right.match.score - left.match.score ||
        right.match.albums.length - left.match.albums.length ||
        lengthGap(left.match, tags.durationMs) - lengthGap(right.match, tags.durationMs),
    );
  if (!best) return null;
  const { match, agrees } = best;
  const sameSong = pool.filter((entry) => songId(entry) === songId(match));
  const others = new Set(
    pool
      .filter((entry) => entry.score >= bestScore - SAME_SCORE && agreement(entry, tags) === agrees)
      .map(songId),
  );
  const artist = artistLine(match);
  const doubts: string[] = [];
  if (!rightLength.length) doubts.push("Its length differs from the song it sounds like.");
  if (match.score < SURE_SCORE) doubts.push("The sound is only a partial match.");
  if (!titleFits(tags, match))
    doubts.push(`Its tags say “${tags.title}”, but it sounds like “${match.title}” by ${artist}.`);
  else if (!artistAgrees(tags, match))
    doubts.push(`Its tags say ${tags.artist}, but it sounds like the version by ${artist}.`);
  if (others.size > 1) doubts.push("Several songs share this sound.");
  const albums = new Map(
    sameSong.flatMap((entry) => entry.albums).map((entry) => [entry.mbid, entry]),
  );
  return {
    title: match.title,
    artist,
    artistMbids: new Set(match.artists.flatMap(({ mbid }) => (mbid ? [mbid] : []))),
    recordingMbids: new Set([
      match.recordingMbid,
      ...sameSong.map(({ recordingMbid }) => recordingMbid),
    ]),
    score: match.score,
    albums: [...albums.values()],
    doubts,
  };
}

// A song belongs on its artist's own album before an EP, a single, a
// soundtrack, or a compilation.
export function albumRank(type: string, secondaryTypes: readonly string[]) {
  if (secondaryTypes.length)
    return secondaryTypes.every((entry) => entry.toLowerCase() === "soundtrack") ? 4 : 5;
  return { album: 0, ep: 1, single: 2 }[type.toLowerCase()] ?? 3;
}

export function orderAlbums(
  albums: SoundMatch["albums"],
  current: { releaseGroupMbid: string | null; title: string },
) {
  const isCurrent = (album: SoundMatch["albums"][number]) =>
    album.mbid === current.releaseGroupMbid?.toLowerCase() ||
    (!isUnsortedAlbum(current.title) && isSameLibraryName(album.title, current.title));
  const own = albums.find(isCurrent);
  const rest = albums
    .filter((album) => album !== own)
    .toSorted(
      (left, right) =>
        albumRank(left.type, left.secondaryTypes) - albumRank(right.type, right.secondaryTypes),
    );
  return { own: own ?? null, rest };
}

const TYPOGRAPHY: [RegExp, string][] = [
  [/[‘’ʼ′]/gu, "'"],
  [/[“”″]/gu, '"'],
  [/[‐‑‒–—−]/gu, "-"],
  [/…/gu, "..."],
  [/\s+/gu, " "],
];
const plainText = (value: string) =>
  TYPOGRAPHY.reduce((text, [pattern, plain]) => text.replace(pattern, plain), value).trim();

// MusicBrainz sets curly quotes and long dashes. A name that differs in
// nothing else is already right.
export const isSameText = (left: string, right: string) => plainText(left) === plainText(right);

const TILDES = /[~～〜∼˜]+/gu;
const WORD = /\p{L}[\p{L}\p{M}'’]*/gu;
const KEPT_CAPITALS = /^(?:[IVX]+|DJ|MC|TV|UK|USA|EP|OK)$/u;
const LONG_WORD = 5;

function isShouted(title: string) {
  const words = title.match(WORD) ?? [];
  return (
    title === title.toUpperCase() &&
    title !== title.toLowerCase() &&
    words.some((word) => word.length >= LONG_WORD)
  );
}

// Titles without decorative tildes and without shouting. Short names in
// capitals, such as "DNA.", are spelled that way.
export function readableTitle(title: string) {
  const plain = title.replace(TILDES, " ").replace(/\s+/gu, " ").trim() || title;
  if (!isShouted(plain)) return plain;
  return plain.replace(WORD, (word) =>
    KEPT_CAPITALS.test(word) ? word : word.charAt(0) + word.slice(1).toLowerCase(),
  );
}
