import type { InferRequestType, InferResponseType } from "hono/client";
import type { libraryFilesClient } from "../../../utils/api/clients/libraryFiles.ts";

type Files = (typeof libraryFilesClient.files)["low-bitrate"];
type List = InferResponseType<Files["$get"], 200>;
export type Bitrate = InferRequestType<Files["$post"]>["json"]["minimum"];
type Song = Pick<List["items"][number], "id" | "artist" | "title">;

function describeScope(total: number, minimum: number, song?: Song) {
  if (song) return [`“${song.title}”`, song.artist].filter(Boolean).join(" by ");
  if (total === 1) return `the song below ${minimum} kbps`;
  return `all ${total.toLocaleString()} songs below ${minimum} kbps across all pages`;
}

// Freeze the scope and the request together. A Library refresh while the dialog is
// open must never change which files or provider the listener is confirming.
export function planReplacement(
  list: Pick<List, "providers" | "snapshot" | "total">,
  minimum: Bitrate,
  targetKbps: Bitrate,
  sourceId: string,
  song?: Song,
) {
  const provider = list.providers.find((source) => source.id === sourceId);
  if (!provider || !list.snapshot || !list.total || targetKbps < minimum) return null;
  const count = list.total.toLocaleString();
  const scope = describeScope(list.total, minimum, song);
  return {
    json: {
      minimum,
      targetKbps,
      sourceId,
      snapshot: list.snapshot,
      ...(song && { fileId: song.id }),
    },
    title: song || list.total === 1 ? "Replace this song?" : `Replace up to ${count} songs?`,
    body: `Search ${provider.name} for ${scope}. Matches at ${targetKbps} kbps or higher and enabled lossless FLAC copies permanently replace the originals. Back up your music first. Only download music you have permission to use.`,
  };
}

export function replacementSummary({
  total,
  queued,
  alreadyQueued,
  skipped,
}: InferResponseType<Files["$post"], 200>) {
  return [
    `${queued.toLocaleString()} of ${total.toLocaleString()} queued`,
    alreadyQueued && `${alreadyQueued.toLocaleString()} already queued`,
    skipped && `${skipped.toLocaleString()} skipped`,
  ]
    .filter(Boolean)
    .join(" · ");
}
