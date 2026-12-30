import { setImmediate as nextTurn } from "node:timers/promises";
import { SAME_LENGTH_MS } from "./recordings.ts";
import { songNameKeys } from "./songChoice.ts";

export type SongFile = {
  id: number;
  trackId: number;
  recordingMbid: string | null;
  title: string;
  artist: string;
  durationMs: number;
  features: number[] | null;
  fresh: boolean;
};

// How far each part of a sound profile usually lies from song to song,
// measured over a few thousand songs.
const FEATURE_SPREAD = [
  17, 19, 12, 8.5, 7.1, 7.7, 8.8, 9.4, 10, 11, 12, 13, 14, 3.2, 0.15, 60, 26, 26, 32, 27, 3.1, 3.8,
  3.8, 4.1, 6.1, 7.4, 5.7, 4.1, 2.8, 2.7, 3, 3.4, 3.5, 3.6, 3.7, 4, 2.9, 2.8, 0.19, 18, 21, 17, 18,
  17, 2.3, 2.8, 2.9, 3.1,
];
const MOST_SPREAD = 3;
// Copies of one song lie closer than this, whatever their file type.
const NEAR = 0.2 * FEATURE_SPREAD.length;
const SONGS_PER_TURN = 200;

function soundsNear(left: number[], right: number[]) {
  let distance = 0;
  for (const [index, spread] of FEATURE_SPREAD.entries()) {
    const gap = Math.abs((left[index] ?? 0) - (right[index] ?? 0));
    distance += Math.min(gap / spread, MOST_SPREAD);
    if (distance >= NEAR) return false;
  }
  return true;
}

class Groups {
  private readonly parents = new Map<number, number>();

  find(id: number): number {
    let root = id;
    for (let next = this.parents.get(root); next !== undefined; next = this.parents.get(root))
      root = next;
    if (root !== id) this.parents.set(id, root);
    return root;
  }

  join(left: number, right: number) {
    const [a, b] = [this.find(left), this.find(right)];
    if (a !== b) this.parents.set(b, a);
  }
}

const keysOf = (file: SongFile) => [
  `track:${file.trackId}`,
  ...(file.recordingMbid ? [`recording:${file.recordingMbid}`] : []),
  ...songNameKeys(file).map((key) => `name:${key}`),
];

function joinByName(files: SongFile[], groups: Groups) {
  const lastWith = new Map<string, SongFile>();
  for (const file of files) {
    for (const key of keysOf(file)) {
      const last = lastWith.get(key);
      if (last && file.durationMs - last.durationMs <= SAME_LENGTH_MS)
        groups.join(last.id, file.id);
      lastWith.set(key, file);
    }
  }
}

async function joinBySound(files: SongFile[], groups: Groups) {
  for (const [index, file] of files.entries()) {
    if (index % SONGS_PER_TURN === 0) await nextTurn();
    if (!file.features) continue;
    for (let next = index + 1; next < files.length; next += 1) {
      const other = files[next];
      if (!other || other.durationMs - file.durationMs > SAME_LENGTH_MS) break;
      if (!other.features || !(file.fresh || other.fresh)) continue;
      if (soundsNear(file.features, other.features)) groups.join(file.id, other.id);
    }
  }
}

// Files that may be one song: those that share a name, a recording, or a very
// similar sound profile, and run equally long. Each group has a fresh file.
export async function groupLikelyCopies(songs: SongFile[]) {
  const files = songs.toSorted((left, right) => left.durationMs - right.durationMs);
  const groups = new Groups();
  joinByName(files, groups);
  await joinBySound(files, groups);
  const members = new Map<number, SongFile[]>();
  for (const file of files) {
    const root = groups.find(file.id);
    members.set(root, [...(members.get(root) ?? []), file]);
  }
  return [...members.values()]
    .filter((group) => group.length > 1 && group.some(({ fresh }) => fresh))
    .map((group) => group.map(({ id }) => id));
}
