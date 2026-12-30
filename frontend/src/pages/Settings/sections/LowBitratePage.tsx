import { useState } from "react";
import { DotLoader } from "../../../components/DotLoader";
import { Select } from "../../../components/Select";
import { useLowBitrateFiles } from "../../../hooks/useLibraryFileOperation.ts";
import { serverScoped } from "../../../utils/server.ts";
import { SettingsGroup, SettingsNote, SettingsPage, SettingsRow } from "../SettingsLayout";

const PAGE_SIZE = 50;
const MINIMUMS = [128, 160, 192, 256, 320];
const DEFAULT_MINIMUM = 320;
const STORAGE_KEY = "aurral.library.minimumBitrate";

function readMinimum() {
  try {
    const saved = Number(window.localStorage.getItem(serverScoped(STORAGE_KEY)));
    return MINIMUMS.includes(saved) ? saved : DEFAULT_MINIMUM;
  } catch {
    return DEFAULT_MINIMUM;
  }
}

function saveMinimum(minimum: number) {
  try {
    window.localStorage.setItem(serverScoped(STORAGE_KEY), String(minimum));
  } catch {}
}

function LowBitrateList({ minimum }: { minimum: number }) {
  const [offset, setOffset] = useState(0);
  const files = useLowBitrateFiles(minimum, offset, PAGE_SIZE);
  if (files.isError) {
    return (
      <SettingsNote tone="warning">
        Couldn&apos;t load the songs.{" "}
        <button type="button" className="settings-link" onClick={() => files.refetch()}>
          Try again
        </button>
      </SettingsNote>
    );
  }
  if (!files.data) return <DotLoader size="sm" label="Loading songs" />;
  const { items, total } = files.data;
  if (!total) return <SettingsNote>No songs are below {minimum} kbps.</SettingsNote>;
  const last = Math.min(total, offset + PAGE_SIZE);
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
        </SettingsRow>
      ))}
      {total > PAGE_SIZE ? (
        <SettingsRow
          label={`${(offset + 1).toLocaleString()} to ${last.toLocaleString()} of ${total.toLocaleString()}`}
        >
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={offset === 0}
            onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
          >
            Previous
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={last >= total}
            onClick={() => setOffset(offset + PAGE_SIZE)}
          >
            Next
          </button>
        </SettingsRow>
      ) : null}
    </>
  );
}

export function LowBitratePage() {
  const [minimum, setMinimum] = useState(readMinimum);
  const choose = (value: number) => {
    setMinimum(value);
    saveMinimum(value);
  };
  return (
    <SettingsPage title="Low-bitrate songs" back="Library">
      <SettingsGroup note="Lists Library songs below the bitrate you choose, lowest first. Lossless files are never listed.">
        <SettingsRow
          label="Minimum bitrate"
          htmlFor="library-minimum-bitrate"
          help="Songs with a variable bitrate show their average, so a good one can still be below 320."
        >
          <Select
            id="library-minimum-bitrate"
            value={minimum}
            onChange={choose}
            options={MINIMUMS.map((value) => ({ value, label: `${value} kbps` }))}
          />
        </SettingsRow>
        <SettingsNote>
          This page only lists songs. It cannot replace them with better copies yet.
        </SettingsNote>
      </SettingsGroup>
      <SettingsGroup title="Songs">
        <LowBitrateList key={minimum} minimum={minimum} />
      </SettingsGroup>
    </SettingsPage>
  );
}
