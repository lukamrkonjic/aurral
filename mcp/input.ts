import { isRecord } from "../lib/isRecord.ts";
import { asText, AurralError } from "./client.ts";

export type Input = Record<string, unknown>;

export function requiredText(input: Input, name: string) {
  const value = asText(input[name]);
  if (!value) throw new AurralError(`"${name}" is required.`);
  return value;
}

export function wholeNumber(
  input: Input,
  name: string,
  { min, max, fallback }: { min: number; max: number; fallback: number },
) {
  const value = input[name] ?? fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new AurralError(`"${name}" must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

export function choice<Options extends Record<string, string>>(
  input: Input,
  name: string,
  options: Options,
  fallback: keyof Options & string,
) {
  const value = input[name] ?? fallback;
  const match = Object.entries(options).find(([key]) => key === value);
  if (!match) {
    throw new AurralError(`"${name}" must be one of: ${Object.keys(options).join(", ")}.`);
  }
  return match[1];
}

export function songIds(input: Input, name: string, max: number) {
  const value = input[name] ?? [];
  const ids: unknown[] = Array.isArray(value) ? value : [value];
  if (ids.length > max) throw new AurralError(`"${name}" can hold at most ${max} IDs.`);
  const parsed = ids.map(Number);
  const wrong = ids.find((_, index) => !(Number.isSafeInteger(parsed[index]) && ids[index]));
  if (wrong !== undefined || parsed.some((id) => id < 1)) {
    throw new AurralError(
      `"${name}" needs song IDs, such as 123, from search_library, match_songs or get_playlist.`,
    );
  }
  return [...new Set(parsed)];
}

export function rowKeys(input: Input, name: string) {
  const value = input[name];
  const keys = Array.isArray(value) ? value.map((key) => String(key).trim()).filter(Boolean) : [];
  if (!keys.length) throw new AurralError(`"${name}" needs at least one ID from get_playlist.`);
  return [...new Set(keys)];
}

export type NamedSong = { artist: string; title: string; album: string };

export function namedSongs(input: Input, name: string, max: number): NamedSong[] {
  const value = input[name] ?? [];
  const songs = Array.isArray(value)
    ? value.map((song: unknown) => ({
        artist: isRecord(song) ? asText(song.artist) : "",
        title: isRecord(song) ? asText(song.title) : "",
        album: isRecord(song) ? asText(song.album) : "",
      }))
    : [];
  if (!Array.isArray(value) || songs.some((song) => !song.artist || !song.title)) {
    throw new AurralError(`"${name}" needs a list of songs with "artist" and "title".`);
  }
  if (songs.length > max) throw new AurralError(`"${name}" can hold at most ${max} songs.`);
  return songs;
}

/** Reads a YYYY-MM-DD day as local time, at its first or last moment. */
export function day(input: Input, name: string, edge: "start" | "end") {
  const value = asText(input[name]);
  if (!value) return null;
  const time = /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? new Date(`${value}T${edge === "start" ? "00:00:00.000" : "23:59:59.999"}`).getTime()
    : Number.NaN;
  if (Number.isNaN(time)) throw new AurralError(`"${name}" must be a date such as 2015-06-30.`);
  return time;
}
