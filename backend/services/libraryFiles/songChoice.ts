import type { SoundMatch } from "../apiClients/acoustid.ts";
import { isKnownGenre } from "../musicGenres.ts";
import { isSameLibraryName, libraryNameKey } from "../libraryMediaStore.ts";
import { foldDiacritics } from "../../../lib/searchText.ts";
import {
  normalizeAlbumKey,
  withoutFeaturedArtists,
  withoutRemasterLabel,
} from "../trackMatching/titleText.ts";

const SURE_SCORE = 0.9;
const POSSIBLE_SCORE = 0.8;
const SAME_SCORE = 0.05;
const SAME_LENGTH_MS = 10_000;
const SHORTEST_PARTIAL_KEY = 4;
const SHARED_WORDS = 0.6;

const UNNAMED_TITLE =
  /^(?:(?:track|audio\s*track|song)\s*[-_#]?\s*\d+|\d{1,3}|\[?(?:unknown|untitled)(?:\s+(?:title|track))?\]?)$/iu;
const UNNAMED_ARTIST = /^\[?unknown(?:\s+artist)?\]?$/iu;
const WEBSITE = /\bwww\.|[\p{L}\p{N}-]{2,}\.(?:com|net|org|ru|info|biz)(?![\p{L}\p{N}])/iu;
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

// A folder of loose songs or of one genre is not an album a song belongs to,
// and neither is the website a file came from.
export const isUnsortedAlbum = (title: string) =>
  !title || UNSORTED_ALBUM.test(title) || WEBSITE.test(title) || isKnownGenre(title);

const nameKey = (name: string) => libraryNameKey(name.replaceAll("&", " and "));
const songName = (title: string) => nameKey(withoutRemasterLabel(title));
const lettersOf = (key: string) => key.replace(/[^\p{L}\p{M}\p{N}]+/gu, "") || key;
const artistLine = (match: SoundMatch) => match.artists.map(({ name }) => name).join(", ");
const songId = (match: SoundMatch) =>
  [songName(match.title), nameKey(match.artists[0]?.name ?? "")].map(lettersOf).join("|");

// "Im So Paid" spells "I'm So Paid", and "AC Newman" spells "A.C. Newman".
const holds = (whole: string, part: string) =>
  lettersOf(whole) === lettersOf(part) ||
  (part.length >= SHORTEST_PARTIAL_KEY && whole.includes(part));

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
  const tagged = nameKey(tags.artist);
  const title = nameKey(tags.title);
  return match.artists.some(({ name }) => {
    const found = nameKey(name);
    return Boolean(found) && (holds(tagged, found) || holds(found, tagged) || holds(title, found));
  });
}

const GUESTS = /[([]\s*(?:feat|ft|featuring|with|prod)\b\.?[^)\]]*[)\]]/giu;
const ORIGINAL = /[([-]\s*original(?:\s+(?:mix|version))?\s*[)\]]?\s*$/iu;
const ARTIST_JOINER = /\s*(?:[,;/&×+]|\b(?:feat|ft|featuring|with|and|x|vs)\b\.?)\s*/iu;

const plainKey = (name: string) => lettersOf(nameKey(foldDiacritics(name)));
const bareTitle = (title: string) =>
  plainKey(
    withoutRemasterLabel(
      withoutFeaturedArtists(title.replace(GUESTS, " ")).replace(ORIGINAL, "").trim(),
    ),
  );
const artistKeys = (artist: string) => artist.split(ARTIST_JOINER).map(plainKey).filter(Boolean);

// One key for each artist, so songs that share a key are called the same.
// Guests, "Original Mix" and accents do not matter, while "Live" and "Remix"
// name another version.
export function songNameKeys({ title, artist }: Pick<SongTags, "title" | "artist">) {
  if (isUnnamedTitle(title) || isUnnamedArtist(artist)) return [];
  const name = bareTitle(title);
  return artistKeys(artist).map((key) => `${name}|${key}`);
}

export function isSameSongName(
  left: Pick<SongTags, "title" | "artist">,
  right: Pick<SongTags, "title" | "artist">,
) {
  const keys = new Set(songNameKeys(right));
  return songNameKeys(left).some((key) => keys.has(key));
}

const VERSION_WORD =
  /^(?:acoustic|a?capp?ella|bootleg|clean|cover|demo|dub|edit|explicit|extended|flip|instrumental|karaoke|live|mix|nightcore|orchestral?|piano|radio|remix|reprise|rework|slowed|sped|unplugged|version|vip|vocal)$/u;
const hasVersionWord = (words: Set<string>) => [...words].some((word) => VERSION_WORD.test(word));

// For two files with practically the same sound: another artist credit or
// another spelling of the title is still the same song, and a word such as
// "Clean" or "Instrumental" in only one of them is not.
export function isSameSongRespelled(
  left: Pick<SongTags, "title" | "artist">,
  right: Pick<SongTags, "title" | "artist">,
) {
  if (isUnnamedTitle(left.title) || isUnnamedTitle(right.title)) return false;
  if (bareTitle(left.title) === bareTitle(right.title)) return true;
  const artists = new Set(artistKeys(right.artist));
  return (
    artistKeys(left.artist).some((key) => artists.has(key)) &&
    titleResembles(foldDiacritics(left.title), foldDiacritics(right.title)) &&
    !hasVersionWord(wordsOf(left.title).symmetricDifference(wordsOf(right.title)))
  );
}

const lengthGap = (match: SoundMatch, durationMs: number | null) =>
  match.durationMs !== null && durationMs ? Math.abs(match.durationMs - durationMs) : 0;

const titleFits = (tags: SongTags, match: SoundMatch) =>
  titleAgrees(tags.title, match.title) ||
  (artistAgrees(tags, match) && titleResembles(tags.title, match.title));

function agreement(match: SoundMatch, tags: SongTags) {
  if (tags.recordingMbid && match.recordingMbid === tags.recordingMbid.toLowerCase()) return 5;
  const byArtist = artistAgrees(tags, match);
  if (byArtist && lettersOf(songName(tags.title)) === lettersOf(songName(match.title))) return 4;
  return (titleFits(tags, match) ? 2 : 0) + (byArtist ? 1 : 0);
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

const numbersIn = (title: string) => title.match(/\d+/gu)?.join(" ") ?? "";
const performanceIn = (title: string) =>
  title.match(/\b(?:live|unplugged|acoustic|demos?|instrumentals?)\b/iu)?.[0].toLowerCase();
const ALBUM_LABEL =
  /(?<=\S) (?:(?:original )?(?:soundtrack|score|ost|motion picture|(?:songs|music) from)|filmmusiken|eps?|cds|web|incl)\b.*$/u;
const coreAlbumName = (title: string) =>
  normalizeAlbumKey(foldDiacritics(title).replace(/\([^)]*\)|\[[^\]]*\]/gu, " ")).replace(
    ALBUM_LABEL,
    "",
  );

// "Submarine Soundtrack" and "Submarine (Deluxe)" name the album "Submarine",
// while "Hits, Vol. 1" is not "Hits, Vol. 2" and "Hits (Live)" is not "Hits".
function isNearAlbumName(left: string, right: string) {
  const name = coreAlbumName(left);
  return (
    name !== "" &&
    name === coreAlbumName(right) &&
    numbersIn(left) === numbersIn(right) &&
    performanceIn(left) === performanceIn(right)
  );
}

export function orderAlbums(
  albums: SoundMatch["albums"],
  current: { releaseGroupMbid: string | null; title: string },
) {
  const named = !isUnsortedAlbum(current.title);
  const own =
    albums.find(
      (album) =>
        album.mbid === current.releaseGroupMbid?.toLowerCase() ||
        (named && isSameLibraryName(album.title, current.title)),
    ) ?? albums.find((album) => named && isNearAlbumName(album.title, current.title));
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

const isAllCapitals = (title: string) =>
  title === title.toUpperCase() && title !== title.toLowerCase();

function isShouted(title: string) {
  const words = title.match(WORD) ?? [];
  return isAllCapitals(title) && words.some((word) => word.length >= LONG_WORD);
}

const withoutShouting = (title: string) =>
  title.replace(WORD, (word) =>
    KEPT_CAPITALS.test(word) ? word : word.charAt(0) + word.slice(1).toLowerCase(),
  );

// Titles without decorative tildes and without shouting. Short names in
// capitals, such as "DNA.", are spelled that way.
export function readableTitle(title: string) {
  const plain = title.replace(TILDES, " ").replace(/\s+/gu, " ").trim() || title;
  return isShouted(plain) ? withoutShouting(plain) : plain;
}

const baseSpelling = (title: string) => foldDiacritics(plainText(title)).toLowerCase();
const countAccents = (title: string) =>
  [...title.normalize("NFC")].filter((letter) => foldDiacritics(letter) !== letter).length;
const isAllLowerCase = (title: string) => title === title.toLowerCase();

// MusicBrainz decides what a song is called. When only capitals or accents
// differ, a title keeps its own spelling unless it lost them.
export function chooseTitle(current: string, found: string) {
  const wanted = readableTitle(found);
  if (!current || baseSpelling(current) !== baseSpelling(wanted)) return wanted;
  const accents = countAccents(plainText(current)) - countAccents(plainText(wanted));
  if (accents > 0) return isAllCapitals(current) ? withoutShouting(current) : current;
  const lost = accents < 0 || isAllCapitals(current) || isAllLowerCase(current);
  return lost && !isSameText(current, wanted) ? wanted : current;
}
