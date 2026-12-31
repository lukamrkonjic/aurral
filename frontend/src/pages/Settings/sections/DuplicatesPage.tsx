import { useState } from "react";
import { parseResponse, type InferResponseType } from "hono/client";
import { DotLoader } from "../../../components/DotLoader";
import {
  ACTIVE_LIBRARY_FILE_STATUSES,
  refreshLibraryFiles,
  useDuplicates,
  useLibraryFileOperation,
  useLibraryFiles,
  useLiveFileOperation,
  useMergedSongs,
} from "../../../hooks/useLibraryFileOperation.ts";
import { libraryFilesClient } from "../../../utils/api/clients/libraryFiles.ts";
import LibraryFileButton from "../components/LibraryFileButton";
import LibraryFileOperation, { describeCopy, plural } from "../components/LibraryFileOperation";
import LibraryUpkeepRow from "../components/LibraryUpkeepRow";
import { SettingsGroup, SettingsNote, SettingsPage, SettingsRow } from "../SettingsLayout";
import { useServerSettings } from "../SettingsProviders";
import { formatBytes } from "../utils/formatBytes.ts";

const PAGE_SIZE = 20;
const NOTE =
  "Listens to your songs to find the ones you have more than once, on any album and in any file type. The best copy stays: lossless first, then the highest bitrate. It takes over the favorites, play counts and playlists of the others.";

type Operation = NonNullable<ReturnType<typeof useLibraryFileOperation>["data"]>;
type MergedSong = InferResponseType<
  typeof libraryFilesClient.files.duplicates.merged.$get,
  200
>["items"][number];

const isActive = (operation: { status: string } | null | undefined) =>
  Boolean(operation && ACTIVE_LIBRARY_FILE_STATUSES.has(operation.status));

function FindButton({ operation, disabled }: { operation: Operation | null; disabled: boolean }) {
  const waiting = operation?.status === "review";
  return (
    <LibraryFileButton
      label="Find duplicates"
      busyLabel="Starting…"
      tone={waiting ? "secondary" : "primary"}
      disabled={disabled}
      failed="The check could not start."
      confirm={
        waiting
          ? {
              title: "Find duplicates again?",
              body: "A new list replaces the one you have not applied yet.",
              confirmLabel: "Find again",
            }
          : null
      }
      run={() => parseResponse(libraryFilesClient.files.duplicates.$post())}
    />
  );
}

function MergeButton({ operation, disabled }: { operation: Operation; disabled: boolean }) {
  const { proposed = 0, uncertain = 0 } = operation.approved ?? {};
  const songs = plural(proposed + uncertain, "song");
  if (operation.status !== "review") return null;
  return (
    <LibraryFileButton
      tone="primary"
      label={`Merge ${songs}`}
      busyLabel="Starting…"
      disabled={disabled || !(proposed + uncertain)}
      failed="Aurral could not start. Nothing was changed."
      confirm={{
        title: `Merge ${songs}?`,
        body: "Keeps the copy you chose for each song and puts it in every playlist that had one of the others. The other files are set aside, so you can put them back. Songs you left unticked stay as they are.",
        confirmLabel: `Merge ${songs}`,
      }}
      run={() =>
        parseResponse(
          libraryFilesClient.files.operations[":id"].apply.$post({
            param: { id: String(operation.id) },
          }),
        )
      }
    />
  );
}

function PutBackButton({ song, disabled }: { song: MergedSong; disabled: boolean }) {
  return (
    <LibraryFileButton
      label="Put back"
      busyLabel="Starting…"
      disabled={disabled}
      failed="Aurral could not put it back. Nothing was changed."
      run={() =>
        parseResponse(
          libraryFilesClient.files.operations[":id"].undo.$post({
            param: { id: String(song.operationId) },
            json: { positions: [song.position] },
          }),
        )
      }
    />
  );
}

function MergedSongRow({ song, disabled }: { song: MergedSong; disabled: boolean }) {
  const kept = song.copies.find(({ keep }) => keep);
  const removed = song.copies.filter((copy) => copy.removed);
  return (
    <SettingsRow
      label={[kept?.title, kept?.artist].filter(Boolean).join(" · ")}
      help={
        <>
          Kept {kept ? describeCopy(kept) : "another copy"}
          <br />
          Removed {removed.map(describeCopy).join(", ")}
        </>
      }
    >
      <PutBackButton song={song} disabled={disabled} />
    </SettingsRow>
  );
}

function MergedSongs({
  removed,
  disabled,
}: {
  removed: { files: number; bytes: number };
  disabled: boolean;
}) {
  const [offset, setOffset] = useState(0);
  const songs = useMergedSongs(removed.files, offset, PAGE_SIZE);
  const { items = [], total = 0 } = songs.data ?? {};
  const copies = `${removed.files.toLocaleString()} removed ${removed.files === 1 ? "copy" : "copies"}`;
  return (
    <SettingsGroup title="Merged songs">
      <SettingsRow
        label={`${copies} · ${formatBytes(removed.bytes)}`}
        help="Set aside in your Library folder. Delete them to free the space. After that you can't put them back."
      >
        <LibraryFileButton
          tone="danger"
          label="Delete copies"
          busyLabel="Deleting…"
          disabled={disabled}
          failed="Aurral could not delete all of them. Try again."
          confirm={{
            title: `Delete ${copies}?`,
            body: `Frees ${formatBytes(removed.bytes)}. The copies you kept stay in your Library. This can't be undone.`,
            confirmLabel: "Delete copies",
          }}
          run={() => parseResponse(libraryFilesClient.files.duplicates.removed.$delete())}
        />
      </SettingsRow>
      {songs.isError ? (
        <SettingsNote tone="warning">
          Couldn&apos;t load the merged songs.{" "}
          <button type="button" className="settings-link" onClick={() => songs.refetch()}>
            Try again
          </button>
        </SettingsNote>
      ) : null}
      {items.map((song) => (
        <MergedSongRow
          key={`${song.operationId}-${song.position}`}
          song={song}
          disabled={disabled}
        />
      ))}
      {total > PAGE_SIZE ? (
        <SettingsRow
          label={`${(offset + 1).toLocaleString()} to ${Math.min(total, offset + PAGE_SIZE).toLocaleString()} of ${total.toLocaleString()}`}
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
            disabled={offset + PAGE_SIZE >= total}
            onClick={() => setOffset(offset + PAGE_SIZE)}
          >
            Next
          </button>
        </SettingsRow>
      ) : null}
    </SettingsGroup>
  );
}

export function DuplicatesPage() {
  const { showError } = useServerSettings();
  const latest = useLiveFileOperation(useLibraryFiles().data?.operation);
  const duplicates = useDuplicates();
  const operation = useLiveFileOperation(duplicates.data?.operation);
  const disabled = isActive(operation) || isActive(latest);
  if (duplicates.isError) {
    return (
      <SettingsPage title="Duplicate songs" back="Library">
        <SettingsGroup>
          <SettingsNote tone="warning">
            Couldn&apos;t load your duplicates.{" "}
            <button type="button" className="settings-link" onClick={() => duplicates.refetch()}>
              Try again
            </button>
          </SettingsNote>
        </SettingsGroup>
      </SettingsPage>
    );
  }
  return (
    <SettingsPage title="Duplicate songs" back="Library">
      <SettingsGroup note={NOTE}>
        {duplicates.data ? (
          <>
            <SettingsRow
              label="Check your Library"
              help="Lists what it finds. Nothing changes until you approve it."
            >
              <FindButton operation={operation} disabled={disabled} />
            </SettingsRow>
            <LibraryUpkeepRow
              kind="duplicates"
              everyHours={duplicates.data.everyHours}
              help="Looks at new songs and merges the copies it is sure of. The others wait here for you."
            />
          </>
        ) : (
          <DotLoader size="sm" label="Loading duplicates" />
        )}
      </SettingsGroup>
      {operation ? (
        <SettingsGroup title="Results">
          <LibraryFileOperation
            operation={operation}
            onChanged={refreshLibraryFiles}
            showError={showError}
            action={<MergeButton operation={operation} disabled={disabled} />}
          />
        </SettingsGroup>
      ) : null}
      {duplicates.data?.removed.files ? (
        <MergedSongs removed={duplicates.data.removed} disabled={disabled} />
      ) : null}
    </SettingsPage>
  );
}
