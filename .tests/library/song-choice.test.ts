import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import type { SoundMatch } from "../../backend/services/apiClients/acoustid.ts";
import {
  albumRank,
  chooseSong,
  chooseTitle,
  isSameSongName,
  isSameSongRespelled,
  isSameText,
  isUnsortedAlbum,
  orderAlbums,
  readableTitle,
} from "../../backend/services/libraryFiles/songChoice.ts";

const match = (title: string, artist: string, more: Partial<SoundMatch> = {}): SoundMatch => ({
  recordingMbid: `${title}|${artist}`.toLowerCase(),
  title,
  artists: [{ mbid: artist.toLowerCase(), name: artist }],
  durationMs: 200_000,
  score: 0.97,
  albums: [],
  ...more,
});
const tags = (title: string, artist: string, durationMs = 200_000) => ({
  title,
  artist,
  recordingMbid: "",
  durationMs,
});

test("titles lose tildes and shouting, and keep short names in capitals", () => {
  assert.equal(readableTitle("~ Midnight Drive ～"), "Midnight Drive");
  assert.equal(readableTitle("MIDNIGHT DRIVE"), "Midnight Drive");
  assert.equal(readableTitle("DON’T STOP BELIEVIN’"), "Don’t Stop Believin’");
  assert.equal(readableTitle("DNA."), "DNA.");
  assert.equal(readableTitle("1.000.000 Nollor"), "1.000.000 Nollor");
  assert.equal(readableTitle("~"), "~");
});

test("a song whose tags agree is sure", () => {
  for (const [title, artist] of [
    ["Midnight Drive", "The Band"],
    ["midnight drive (Official Video)", "the band"],
    ["The Band - Midnight Drive", ""],
    ["Track 07", ""],
  ] as const) {
    assert.deepEqual(
      chooseSong([match("Midnight Drive", "The Band")], tags(title, artist))?.doubts,
      [],
    );
  }
});

test("a slightly different spelling is the same song only by the same artist", () => {
  const found = [
    match("You Suck Charlie", "Joji", { durationMs: 104_590 }),
    match("You Suck Charlie", "Joji", { recordingMbid: "live", durationMs: 128_000, score: 0.99 }),
  ];
  const song = chooseSong(found, tags("U Suck Charlie", "Joji", 106_292));
  assert.equal(song?.recordingMbids.has("live"), false);
  assert.deepEqual(song?.doubts, []);
  assert.equal(chooseSong(found, tags("U Suck Charlie", "Someone", 106_292))?.doubts.length, 1);
  const second = [match("Long Night Part 2", "The Band")];
  assert.equal(chooseSong(second, tags("Long Night, Part 1", "The Band"))?.doubts.length, 1);
});

test("a missing apostrophe or dot, or a written-out “and”, is not another title or artist", () => {
  for (const [title, artist, foundTitle, foundArtist] of [
    ["Im So Paid", "Akon", "I’m So Paid", "Akon"],
    ["Beach Bummer", "A.C. Newman", "Beach Bummer", "AC Newman"],
    ["You & I", "Belle & Sebastian", "You and I", "Belle and Sebastian"],
  ] as const) {
    const song = chooseSong([match(foundTitle, foundArtist)], tags(title, artist));
    assert.deepEqual(song?.doubts, [], title);
  }
  const symbols = chooseSong([match("Midnight Drive", "!!!")], tags("Midnight Drive", "???"));
  assert.equal(symbols?.doubts.length, 1);
});

test("a title that differs only in capitals or accents keeps the better spelling", () => {
  for (const [current, found, chosen] of [
    ["Highed Up w/ kloudbug", "HIGHED UP w/ kloudbug", "Highed Up w/ kloudbug"],
    ["När Solen Går Ner", "När solen går ner", "När Solen Går Ner"],
    ["Mišo moj", "Miso moj", "Mišo moj"],
    ["MIŠO MOJ", "Miso moj", "Mišo Moj"],
    ["Miso moj", "Mišo moj", "Mišo moj"],
    ["MOJ DOM", "Moj dom", "Moj dom"],
    ["DNA.", "DNA.", "DNA."],
    ["FIRST SONG", "First Song", "First Song"],
    ["first song", "First Song", "First Song"],
    ["First Song ~", "First Song", "First Song"],
    ["Round Whippin", "Round Whippin'", "Round Whippin'"],
    ["Don't Stop", "Don’t Stop", "Don't Stop"],
    ["", "First Song", "First Song"],
  ] as const) {
    assert.equal(chooseTitle(current, found), chosen, current);
  }
});

test("a song is uncertain when its tags, length, or score speak against it", () => {
  const found = [match("Midnight Drive", "The Band")];
  assert.equal(chooseSong(found, tags("1.000.000 Nollor", "Someone"))?.doubts.length, 1);
  assert.equal(chooseSong(found, tags("Midnight Drive", "Someone"))?.doubts.length, 1);
  assert.equal(chooseSong(found, tags("Midnight Drive", "The Band", 260_000))?.doubts.length, 1);
  const weak = [match("Midnight Drive", "The Band", { score: 0.85 })];
  assert.equal(chooseSong(weak, tags("Midnight Drive", "The Band"))?.doubts.length, 1);
  const poor = [match("Midnight Drive", "The Band", { score: 0.5 })];
  assert.equal(chooseSong(poor, tags("Midnight Drive", "The Band")), null);
});

test("tags decide between songs that share a sound, and without them it is uncertain", () => {
  const found = [
    match("Wrong Name", "Uploader", { score: 0.99 }),
    match("Midnight Drive", "The Band"),
  ];
  const named = chooseSong(found, tags("Midnight Drive", "The Band"));
  assert.equal(named?.title, "Midnight Drive");
  assert.deepEqual(named?.doubts, []);
  assert.deepEqual(chooseSong(found, tags("Track 1", ""))?.doubts, [
    "Several songs share this sound.",
  ]);
});

test("exact tags decide between versions of a song that share a sound", () => {
  const found = [
    match("Midnight Drive (live)", "The Band", { score: 0.99 }),
    match("Midnight Drive", "The Band"),
  ];
  const exact = chooseSong(found, tags("midnight drive", "The Band"));
  assert.equal(exact?.title, "Midnight Drive");
  assert.deepEqual(exact?.doubts, []);
  for (const title of ["Midnight Drive (Instrumental)", "Track 1"])
    assert.equal(chooseSong(found, tags(title, "The Band"))?.doubts.length, 1, title);
});

test("a folder of loose songs, a genre, or a website is no album", () => {
  for (const title of [
    ...["", "Singles", "Unknown Album", "Hip Hop", "Techno"],
    ...["HotNewHipHop.com", "www.primemusic.ru", "MYPATOGHDL.Com", "vk.com/recordchelny"],
  ])
    assert.equal(isUnsortedAlbum(title), true, title);
  for (const title of ["Discovery", "Vol.1", "Comfort", "Mr. Network"])
    assert.equal(isUnsortedAlbum(title), false, title);
});

test("an album tag with extra words is still the album a song is on", () => {
  const album = (title: string) => ({ mbid: title, title, type: "Album", secondaryTypes: [] });
  const ownAlbum = (tagged: string, listed: string[]) =>
    orderAlbums(listed.map(album), { releaseGroupMbid: null, title: tagged }).own?.title;
  for (const [tagged, listed] of [
    ["Submarine Soundtrack", "Submarine"],
    ["Submarine - Original Songs From The Film", "Submarine"],
    ["La Même Pour Moi EP", "La Meme Pour Moi"],
    ["Prime Mover (Extended Versions)", "Prime Mover"],
    ["Life of Benefits EP - Kraftek", "Life Of Benefits EP"],
  ] as const) {
    assert.equal(ownAlbum(tagged, ["Hits", listed]), listed, tagged);
  }
  assert.equal(ownAlbum("Hits Live", ["Hits", "Hits Live"]), "Hits Live");
  assert.equal(ownAlbum("Hits, Vol. 1", ["Hits, Vol. 2"]), undefined);
  for (const [tagged, listed] of [
    ["Love Actually Soundtrack", "Love"],
    ["Hits (Live)", "Hits"],
    ["One Tree Hill", "Everything All the Time"],
  ] as const) {
    assert.equal(ownAlbum(tagged, [listed]), undefined, tagged);
  }
});

test("an artist's album comes before singles, soundtracks, and compilations", () => {
  const ranks = [
    albumRank("Album", []),
    albumRank("EP", []),
    albumRank("Single", []),
    albumRank("Album", ["Soundtrack"]),
    albumRank("Album", ["Compilation"]),
  ];
  assert.deepEqual(
    ranks,
    ranks.toSorted((left, right) => left - right),
  );
  assert.equal(new Set(ranks).size, ranks.length);
});

test("curly quotes and long dashes are not a difference", () => {
  assert.equal(isSameText("Don't Stop - Live", "Don’t Stop – Live"), true);
  assert.equal(isSameText("Dont Stop", "Don’t Stop"), false);
});

test("copies share a name when only the credits or the edition differ", () => {
  const song = (title: string, artist: string) => ({ title, artist });
  const same: [ReturnType<typeof song>, ReturnType<typeof song>][] = [
    [song("Night Drive", "The Drivers"), song("Night Drive (Original Mix)", "The Drivers")],
    [song("Night Drive", "The Drivers"), song("night drive", "The Drivers feat. Someone")],
  ];
  for (const [left, right] of same) assert.equal(isSameSongName(left, right), true, right.title);
  const others: [ReturnType<typeof song>, ReturnType<typeof song>][] = [
    [song("Night Drive", "The Drivers"), song("Night Drive (Live)", "The Drivers")],
    [song("Night Drive", "The Drivers"), song("Night Drive", "Someone Else")],
    [song("Track 07", "The Drivers"), song("Track 07", "The Drivers")],
    [song("Night Drive", "Unknown Artist"), song("Night Drive", "Unknown Artist")],
  ];
  for (const [left, right] of others) assert.equal(isSameSongName(left, right), false, right.title);
});

test("files with the same sound may spell a song in two ways, but not name two versions", () => {
  const song = (title: string, artist: string) => ({ title, artist });
  const same: [ReturnType<typeof song>, ReturnType<typeof song>][] = [
    [song("Aj Ca Volin Te", "Klapa Kampanel"), song("Aj ća, volim te", "Klapa Kampanel")],
    [song("Konoba", "Tomislav Bralić"), song("Konoba", "Klapa Intrade")],
  ];
  for (const [left, right] of same)
    assert.equal(isSameSongRespelled(left, right), true, right.title);
  const others: [ReturnType<typeof song>, ReturnType<typeof song>][] = [
    [song("Wiseman", "Slightly Stoopid"), song("Wiseman (Acoustic)", "Slightly Stoopid")],
    [song("Volto di donna", "Umiliani"), song("Volto di donna - Orchestra Version", "Umiliani")],
    [song("Fireside", "Brett Bixby"), song("Bixby", "Brett")],
    [song("Track 07", "The Drivers"), song("Track 07", "Someone Else")],
  ];
  for (const [left, right] of others)
    assert.equal(isSameSongRespelled(left, right), false, right.title);
});
