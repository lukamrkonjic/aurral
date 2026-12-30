import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import type { SoundMatch } from "../../backend/services/apiClients/acoustid.ts";
import {
  albumRank,
  chooseSong,
  isSameText,
  isUnsortedAlbum,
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

test("a folder of loose songs or of a genre is no album", () => {
  for (const title of ["", "Singles", "Unknown Album", "Hip Hop", "Techno"])
    assert.equal(isUnsortedAlbum(title), true, title);
  assert.equal(isUnsortedAlbum("Discovery"), false);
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
