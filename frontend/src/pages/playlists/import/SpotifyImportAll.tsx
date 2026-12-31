import { useEffect, useRef } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { DotLoader } from "../../../components/DotLoader";
import { Select } from "../../../components/Select";
import { useAuth } from "../../../contexts/AuthContext";
import { queryClient, queryKeys } from "../../../queryClient.ts";
import { playlistImportsClient } from "../../../utils/api/clients/playlistImports.ts";
import type { ApiError } from "../../../utils/api/core.ts";
import { SettingsGroup, SettingsNote, SettingsRow } from "../../Settings/SettingsLayout.tsx";
import { formatTrackTotal } from "../playlistPageUtils.ts";
import { SYNC_INTERVAL_OPTIONS } from "./syncIntervals.ts";

const allClient = playlistImportsClient.import.spotify.all;
type ImportAllResponse = InferResponseType<typeof allClient.$get, 200>;
type ImportAllRun = NonNullable<ImportAllResponse["run"]>;

const plural = (count: number) => `${count.toLocaleString()} playlist${count === 1 ? "" : "s"}`;

export function useSpotifyImportAll(params: {
  active: boolean;
  connected: boolean;
  onEnded: () => void;
  onError: (error: ApiError) => void;
}) {
  const { active, connected, onEnded, onError } = params;
  const { hasFeature } = useAuth();
  const enabled = active && connected && hasFeature("spotifyImportAll");
  const { data } = useQuery({
    queryKey: queryKeys.spotifyImportAll,
    queryFn: () => parseResponse(allClient.$get()),
    enabled,
    staleTime: 0,
    refetchInterval: (query) => (query.state.data?.run?.state === "running" ? 2000 : false),
  });
  const save = (next: ImportAllResponse) =>
    queryClient.setQueryData(queryKeys.spotifyImportAll, next);
  const start = useMutation({
    mutationFn: (syncIntervalHours: number) =>
      parseResponse(allClient.$post({ json: { syncIntervalHours } })),
    onSuccess: save,
    onError,
  });
  const stop = useMutation({
    mutationFn: () => parseResponse(allClient.$delete()),
    onSuccess: save,
    onError,
  });
  const run = (enabled && data?.run) || null;
  const running = run?.state === "running";
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running) onEnded();
    wasRunning.current = running;
  }, [running, onEnded]);
  return { enabled, run, running, start, stop };
}

export function SpotifyImportAllOptions({
  playlists,
  syncIntervalHours,
  disabled,
  onChangeSyncInterval,
}: {
  playlists: { trackCount?: number | null }[];
  syncIntervalHours: number;
  disabled: boolean;
  onChangeSyncInterval: (hours: number) => void;
}) {
  const tracks = playlists.reduce((sum, playlist) => sum + (playlist.trackCount ?? 0), 0);
  return (
    <>
      <SettingsGroup>
        <SettingsRow
          label="Sync"
          htmlFor="playlist-import-all-interval"
          help={
            syncIntervalHours > 0
              ? "Synced playlists follow Spotify and can't be edited here."
              : "Playlists are copied once, and you can edit them here."
          }
        >
          <Select
            id="playlist-import-all-interval"
            value={syncIntervalHours}
            onChange={onChangeSyncInterval}
            disabled={disabled}
            options={SYNC_INTERVAL_OPTIONS}
          />
        </SettingsRow>
      </SettingsGroup>
      <SettingsNote>
        {plural(playlists.length)} with {formatTrackTotal(tracks)}. Songs you don&rsquo;t have
        download with your sources. Empty playlists and ones you already imported are skipped.
      </SettingsNote>
    </>
  );
}

export function SpotifyImportAllButton({
  count,
  importing,
  onClick,
}: {
  count: number;
  importing: boolean;
  onClick: () => void;
}) {
  return (
    <button type="button" className="btn btn-primary btn-sm" onClick={onClick} disabled={importing}>
      {importing ? <DotLoader size="sm" label={null} /> : null}
      Import {plural(count)}
    </button>
  );
}

const summaryOf = ({ imported, tracks, skipped, failed }: ImportAllRun) =>
  [
    `${plural(imported)} imported with ${formatTrackTotal(tracks)}`,
    skipped > 0 ? `${skipped.toLocaleString()} skipped` : null,
    failed.length > 0 ? `${failed.length.toLocaleString()} not imported` : null,
  ]
    .filter(Boolean)
    .join(" · ");

function FailedPlaylists({ failed }: { failed: ImportAllRun["failed"] }) {
  if (failed.length === 0) return null;
  return (
    <details className="playlist-import__failed">
      <summary>{plural(failed.length)} not imported</summary>
      {failed.map(({ name, reason }, index) => (
        <div key={index} className="playlist-import__track">
          <span className="playlist-import__track-title">{name}</span>
          <span className="playlist-import__track-artist">{reason}</span>
        </div>
      ))}
    </details>
  );
}

export function SpotifyImportAllStatus({
  run,
  starting,
  stopping,
  canStart,
  onOpen,
  onStop,
}: {
  run: ImportAllRun | null;
  starting: boolean;
  stopping: boolean;
  canStart: boolean;
  onOpen: () => void;
  onStop: () => void;
}) {
  const openButton = (
    <button
      type="button"
      className="btn btn-secondary btn-sm"
      onClick={onOpen}
      disabled={!canStart || starting}
    >
      Import all…
    </button>
  );
  if (!run) {
    return (
      <SettingsGroup>
        <SettingsRow label="All playlists" help="Import every playlist in one go.">
          {openButton}
        </SettingsRow>
      </SettingsGroup>
    );
  }
  if (run.state !== "running") {
    return (
      <SettingsGroup>
        <SettingsRow
          label={run.state === "finished" ? "All playlists imported" : "Import stopped"}
          help={summaryOf(run)}
        >
          {openButton}
        </SettingsRow>
        {run.message ? <SettingsNote tone="warning">{run.message}</SettingsNote> : null}
        <FailedPlaylists failed={run.failed} />
      </SettingsGroup>
    );
  }
  const count = `${run.done.toLocaleString()} of ${plural(run.total)}`;
  return (
    <SettingsGroup>
      <SettingsRow label={`Importing ${count}`} help={run.current ?? "Starting…"}>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={onStop}
          disabled={stopping}
        >
          {stopping ? <DotLoader size="sm" label={null} /> : null}
          Stop
        </button>
      </SettingsRow>
      <div>
        <progress
          className="playlist-import__progress"
          aria-label="Importing all playlists"
          value={run.done}
          max={run.total}
        />
      </div>
      <SettingsNote>You can close this window. The import keeps going.</SettingsNote>
      <FailedPlaylists failed={run.failed} />
    </SettingsGroup>
  );
}
