import type { Outside, Track } from "./music.ts";

const seconds = (track: Track) => Math.round(track.durationMs / 1000);

// Most of Eden's files are silent, so their lengths stand in for their sounds.
// Every song of that length matches, and the file's tags decide between them.
export const acoustid: Outside = {
  hosts: ["api.acoustid.org"],
  respond({ url, body }, music) {
    if (url.pathname !== "/v2/lookup") return undefined;
    const duration = Number(new URLSearchParams(body).get("duration"));
    const tracks = music.albums
      .flatMap((album) => album.tracks)
      .filter((track) => seconds(track) === duration);
    return {
      status: "ok",
      results: tracks.map((track) => ({
        id: track.id,
        score: 0.98,
        recordings: [
          {
            id: track.id,
            title: track.title,
            duration,
            artists: [{ id: track.artist.id, name: track.artist.name }],
            releasegroups: [
              {
                id: track.album.id,
                title: track.album.title,
                type: track.album.type,
                secondarytypes: track.album.secondaryTypes,
              },
            ],
          },
        ],
      })),
    };
  },
};
