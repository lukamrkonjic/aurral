import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { ConfirmModal } from "../../../components/ConfirmModal";
import { DotLoader } from "../../../components/DotLoader";
import { Search } from "../../../components/icons";
import { Select } from "../../../components/Select";
import StatePanel from "../../../components/StatePanel";
import TooltipButton from "../../../components/TooltipButton";
import { useAuth } from "../../../contexts/AuthContext";
import { refreshLibraryFiles, useLowBitrateFiles } from "../../../hooks/useLibraryFileOperation.ts";
import ActivityLink from "../../../navigation/ActivityLink";
import { SettingsLink } from "../../../navigation/settingsRoute";
import { queryClient, queryKeys } from "../../../queryClient.ts";
import { libraryFilesClient } from "../../../utils/api/clients/libraryFiles.ts";
import { apiFetchWithin } from "../../../utils/api/core.ts";
import { refreshActiveDownloads } from "../../../utils/api/endpoints/library.ts";
import { getApiErrorMessage } from "../../../utils/api/errors.ts";
import { paginationRange } from "../../../utils/pagination.ts";
import { serverScoped } from "../../../utils/server.ts";
import { SettingsGroup, SettingsNote, SettingsPage, SettingsRow } from "../SettingsLayout";
import { useServerSettings } from "../SettingsProviders";
import {
  type Bitrate,
  planReplacement,
  replacementSummary,
} from "../utils/lowBitrateReplacement.ts";

const PAGE_SIZE = 50;
const DEFAULT_MINIMUM = 320;
const STORAGE_KEY = "aurral.library.minimumBitrate";
const BITRATES: Bitrate[] = [128, 160, 192, 256, 320];
const BITRATE_OPTIONS = BITRATES.map((value) => ({
  value,
  label: `${value} kbps`,
}));

type Files = ReturnType<typeof useLowBitrateFiles>;
type List = NonNullable<Files["data"]>;
type Plan = NonNullable<ReturnType<typeof planReplacement>>;

function readMinimum() {
  try {
    const saved = Number(window.localStorage.getItem(serverScoped(STORAGE_KEY)));
    return BITRATES.find((value) => value === saved) ?? DEFAULT_MINIMUM;
  } catch {
    return DEFAULT_MINIMUM;
  }
}

function saveMinimum(minimum: number) {
  try {
    window.localStorage.setItem(serverScoped(STORAGE_KEY), String(minimum));
  } catch {}
}

function LowBitrateList({
  files,
  minimum,
  offset,
  setOffset,
  onReplace,
  disabled,
}: {
  files: Files;
  minimum: number;
  offset: number;
  setOffset: (offset: number) => void;
  onReplace?: (file: List["items"][number]) => void;
  disabled: boolean;
}) {
  if (files.isError) {
    return (
      <StatePanel
        role="alert"
        title="Couldn’t load the songs"
        onRetry={() => files.refetch()}
        retrying={files.isFetching}
      />
    );
  }
  if (!files.data) return <DotLoader size="sm" label="Loading songs" />;
  const { items, total } = files.data;
  if (!total) return <StatePanel title={`No songs below ${minimum} kbps`} />;
  return (
    <>
      {items.map((file) => (
        <SettingsRow
          key={file.id}
          label={file.title}
          help={[file.artist, file.album].filter(Boolean).join(" · ")}
        >
          <span className="settings-row__help">
            {file.format} · {file.kbps} kbps
          </span>
          {onReplace ? (
            <TooltipButton
              className="btn btn-ghost btn-icon low-bitrate-action"
              label={`Search and replace ${file.title}`}
              disabled={disabled}
              onClick={() => onReplace(file)}
            >
              <Search aria-hidden="true" />
            </TooltipButton>
          ) : null}
        </SettingsRow>
      ))}
      {total > PAGE_SIZE ? (
        <SettingsRow label={paginationRange(offset / PAGE_SIZE + 1, PAGE_SIZE, total)}>
          <button
            type="button"
            className="btn btn-secondary btn-sm low-bitrate-action"
            disabled={disabled || offset === 0}
            onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
          >
            Previous
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm low-bitrate-action"
            disabled={disabled || offset + PAGE_SIZE >= total}
            onClick={() => setOffset(offset + PAGE_SIZE)}
          >
            Next
          </button>
        </SettingsRow>
      ) : null}
    </>
  );
}

function useReplacementQueue() {
  const { showError, showInfo } = useServerSettings();
  const [plan, setPlan] = useState<Plan | null>(null);
  const queue = useMutation({
    mutationFn: ({ json }: Plan) =>
      parseResponse(
        libraryFilesClient.files["low-bitrate"].$post(
          { json },
          { fetch: apiFetchWithin(10 * 60 * 1000) },
        ),
      ),
    onSuccess: (result, request) => {
      if (request.json.fileId != null) showInfo(replacementSummary(result));
      void queryClient.invalidateQueries({ queryKey: ["activity"] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.playlistStatus });
      void refreshActiveDownloads();
    },
    onError: (error) => {
      showError(
        getApiErrorMessage(
          error,
          "Couldn’t queue replacements. Check Activity before trying again.",
        ),
      );
    },
    onSettled: () => {
      setPlan(null);
      void refreshLibraryFiles();
    },
  });
  const dialog = plan ? (
    <ConfirmModal
      open
      title={plan.title}
      body={plan.body}
      confirmLabel="Search and replace"
      busy={queue.isPending}
      busyLabel="Queuing…"
      onCancel={() => setPlan(null)}
      onConfirm={() => queue.mutate(plan)}
    />
  ) : null;
  return {
    dialog,
    setPlan,
    result: queue.data && replacementSummary(queue.data),
    pending: queue.isPending,
  };
}

function ReplacementControls({
  list,
  minimum,
  targetKbps,
  setTargetKbps,
  source,
  setSourceId,
  disabled,
  onBatch,
  result,
}: {
  list: List;
  minimum: number;
  targetKbps: Bitrate;
  setTargetKbps: (kbps: Bitrate) => void;
  source: string;
  setSourceId: (id: string) => void;
  disabled: boolean;
  onBatch: () => void;
  result?: string;
}) {
  const { providers } = list;
  return (
    <SettingsGroup title="Search and replace">
      {providers.length ? (
        <>
          <SettingsRow
            label="Download provider"
            htmlFor="replacement-provider"
            help="Search this provider across all pages or try one song using the search icon."
          >
            <Select
              id="replacement-provider"
              value={source}
              onChange={setSourceId}
              options={providers.map(({ id, name }) => ({ value: id, label: name }))}
              triggerLabel={
                providers.some((entry) => entry.id === source) ? undefined : "Choose a provider"
              }
            />
          </SettingsRow>
          <SettingsRow
            label="Minimum replacement bitrate"
            help="At least the bitrate chosen above. FLAC also qualifies when enabled. Songs without a match stay unchanged."
            htmlFor="replacement-bitrate"
          >
            <Select
              id="replacement-bitrate"
              value={targetKbps}
              onChange={setTargetKbps}
              options={BITRATE_OPTIONS.filter(({ value }) => value >= minimum)}
            />
          </SettingsRow>
          <SettingsRow
            label={`${list.total.toLocaleString()} ${list.total === 1 ? "song" : "songs"} below ${minimum} kbps`}
            help="Aurral skips songs from albums you aren’t watching and files that have changed since the last scan."
          >
            <button
              type="button"
              className="btn btn-primary btn-sm low-bitrate-action"
              disabled={disabled}
              onClick={onBatch}
            >
              Search and replace…
            </button>
          </SettingsRow>
        </>
      ) : (
        <SettingsNote>
          No compatible download providers are enabled.{" "}
          <SettingsLink className="settings-link" to="downloads">
            Set up downloads
          </SettingsLink>
        </SettingsNote>
      )}
      {result ? (
        <SettingsRow
          label={<span role="status">Last request · {result}</span>}
          help="Queued songs stay in this list until a better copy replaces them."
        >
          <ActivityLink className="settings-link">Open Activity</ActivityLink>
        </SettingsRow>
      ) : null}
    </SettingsGroup>
  );
}

function useLowBitratePage(minimum: number) {
  const { hasFeature } = useAuth();
  const [offset, setOffset] = useState(0);
  const files = useLowBitrateFiles(minimum, offset, PAGE_SIZE);
  // A completed replacement can empty the last page.
  if (files.data && !files.isPlaceholderData && offset && offset >= files.data.total) setOffset(0);
  const list = hasFeature("lowBitrateReplacement") && files.data?.snapshot ? files.data : null;
  return { files, offset, setOffset, list };
}

export function LowBitratePage() {
  const [minimum, setMinimum] = useState(readMinimum);
  const [targetKbps, setTargetKbps] = useState<Bitrate>(DEFAULT_MINIMUM);
  const [sourceId, setSourceId] = useState<string>();
  const { files, offset, setOffset, list } = useLowBitratePage(minimum);
  const queue = useReplacementQueue();
  const source = sourceId ?? list?.providers[0]?.id ?? "";
  const disabled = queue.pending || files.isPlaceholderData || files.isError;
  const batch = list && planReplacement(list, minimum, targetKbps, source);
  const choose = (value: Bitrate) => {
    setMinimum(value);
    saveMinimum(value);
    setOffset(0);
    if (value > targetKbps) setTargetKbps(value);
  };
  return (
    <SettingsPage title="Low-bitrate songs" back="Library">
      <SettingsGroup note="Lists songs from your Library, lowest bitrate first. Lossless files and read-only folders are excluded.">
        <SettingsRow
          label="List songs below"
          htmlFor="library-minimum-bitrate"
          help="Songs with a variable bitrate show their average."
        >
          <Select
            id="library-minimum-bitrate"
            value={minimum}
            onChange={choose}
            options={BITRATE_OPTIONS}
          />
        </SettingsRow>
      </SettingsGroup>
      {list ? (
        <ReplacementControls
          list={list}
          minimum={minimum}
          targetKbps={targetKbps}
          setTargetKbps={setTargetKbps}
          source={source}
          setSourceId={setSourceId}
          disabled={disabled || !batch}
          onBatch={() => queue.setPlan(batch)}
          result={queue.result}
        />
      ) : null}
      <SettingsGroup title="Songs">
        <LowBitrateList
          files={files}
          minimum={minimum}
          offset={offset}
          setOffset={setOffset}
          disabled={disabled}
          onReplace={
            list && batch
              ? (file) => queue.setPlan(planReplacement(list, minimum, targetKbps, source, file))
              : undefined
          }
        />
      </SettingsGroup>
      {queue.dialog}
    </SettingsPage>
  );
}
