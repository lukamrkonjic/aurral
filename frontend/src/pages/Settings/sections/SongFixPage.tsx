import { useState } from "react";
import { parseResponse, type InferResponseType } from "hono/client";
import { DotLoader } from "../../../components/DotLoader";
import { Select } from "../../../components/Select";
import {
  ACTIVE_LIBRARY_FILE_STATUSES,
  refreshLibraryFiles,
  useLibraryFileOperation,
  useLibraryFiles,
  useLiveFileOperation,
  useSongFixer,
} from "../../../hooks/useLibraryFileOperation.ts";
import { libraryFilesClient } from "../../../utils/api/clients/libraryFiles.ts";
import LibraryFileButton from "../components/LibraryFileButton";
import LibraryFileOperation, { plural } from "../components/LibraryFileOperation";
import LibraryUpkeepRow from "../components/LibraryUpkeepRow";
import { SettingsGroup, SettingsNote, SettingsPage, SettingsRow } from "../SettingsLayout";
import { useServerSettings } from "../SettingsProviders";

type Fixer = InferResponseType<typeof libraryFilesClient.files.fix.$get, 200>;
type Fix = NonNullable<ReturnType<typeof useLibraryFileOperation>["data"]>;
type Scope = "unidentified" | "all";

const FIX_NOTE =
  "Recognizes songs by their sound and looks them up in MusicBrainz. Nothing changes until you approve the list, and you can undo it afterwards.";

function UndoButton({ fix, disabled }: { fix: Fix; disabled: boolean }) {
  const songs = plural(Number(fix.counts.done), "song");
  return (
    <LibraryFileButton
      label="Undo"
      busyLabel="Starting…"
      disabled={disabled}
      failed="Aurral could not undo the fixes. Nothing was changed."
      confirm={{
        title: `Undo the fixes to ${songs}?`,
        body: "Puts back the old tags and file names. Songs you changed since stay as they are.",
        confirmLabel: "Undo fixes",
      }}
      run={() =>
        parseResponse(
          libraryFilesClient.files.operations[":id"].undo.$post({
            param: { id: String(fix.id) },
            json: {},
          }),
        )
      }
    />
  );
}

function ApplyButton({ fix, disabled }: { fix: Fix; disabled: boolean }) {
  const approved = Number(fix.approved?.proposed || 0) + Number(fix.approved?.uncertain || 0);
  const songs = plural(approved, "song");
  return (
    <LibraryFileButton
      tone="primary"
      label={`Fix ${songs}`}
      busyLabel="Starting…"
      disabled={disabled || !approved}
      failed="Aurral could not start. Nothing was changed."
      confirm={{
        title: `Fix ${songs}?`,
        body: "Replaces their tags, renames the files, and moves them to their album's folder. Songs you left unticked stay as they are.",
        confirmLabel: `Fix ${songs}`,
      }}
      run={() =>
        parseResponse(
          libraryFilesClient.files.operations[":id"].apply.$post({ param: { id: String(fix.id) } }),
        )
      }
    />
  );
}

function FixAction({ fix, disabled }: { fix: Fix | null; disabled: boolean }) {
  if (!fix) return null;
  return (
    <>
      {Number(fix.counts.done) > 0 ? <UndoButton fix={fix} disabled={disabled} /> : null}
      {fix.status === "review" ? <ApplyButton fix={fix} disabled={disabled} /> : null}
    </>
  );
}

function CheckRow({ fixer, fix, disabled }: { fixer: Fixer; fix: Fix | null; disabled: boolean }) {
  const [scope, setScope] = useState<Scope>("unidentified");
  return (
    <SettingsRow label="Songs to check" htmlFor="library-fix-scope">
      <Select
        id="library-fix-scope"
        value={scope}
        onChange={setScope}
        options={[
          {
            value: "unidentified",
            label: `Not identified yet (${fixer.songs.unidentified.toLocaleString()})`,
          },
          { value: "all", label: `Every song (${fixer.songs.all.toLocaleString()})` },
        ]}
      />
      <LibraryFileButton
        label="Check songs"
        busyLabel="Starting…"
        tone={fix?.status === "review" ? "secondary" : "primary"}
        disabled={disabled || !fixer.keys.app}
        failed="The check could not start."
        confirm={
          fix?.status === "review"
            ? {
                title: "Check again?",
                body: "A new list replaces the one you have not applied yet.",
                confirmLabel: "Check again",
              }
            : null
        }
        run={() => parseResponse(libraryFilesClient.files.fix.$post({ json: { scope } }))}
      />
    </SettingsRow>
  );
}

function MissingKey() {
  return (
    <SettingsNote tone="warning">
      Song recognition needs a free AcoustID application key.{" "}
      <a
        className="settings-link"
        href="https://acoustid.org/new-application"
        target="_blank"
        rel="noopener noreferrer"
      >
        Register one
      </a>
      , set it as <code className="settings-code">ACOUSTID_API_KEY</code> where Aurral runs, then
      restart Aurral.
    </SettingsNote>
  );
}

function MissingUserKey() {
  return (
    <SettingsNote>
      From 1 January 2027 AcoustID also asks for your own user key. Set it as{" "}
      <code className="settings-code">ACOUSTID_USER_KEY</code>.{" "}
      <a
        className="settings-link"
        href="https://acoustid.org/api-key"
        target="_blank"
        rel="noopener noreferrer"
      >
        Get your user key
      </a>
    </SettingsNote>
  );
}

function KeyNotes({ keys }: { keys: Fixer["keys"] }) {
  if (!keys.app) return <MissingKey />;
  return keys.user ? null : <MissingUserKey />;
}

function FixerStart({
  fixer,
  fix,
  disabled,
}: {
  fixer: ReturnType<typeof useSongFixer>;
  fix: Fix | null;
  disabled: boolean;
}) {
  if (fixer.isError) {
    return (
      <SettingsNote tone="warning">
        Couldn&apos;t load the song fixer.{" "}
        <button type="button" className="settings-link" onClick={() => fixer.refetch()}>
          Try again
        </button>
      </SettingsNote>
    );
  }
  if (!fixer.data) return <DotLoader size="sm" label="Loading the song fixer" />;
  return (
    <>
      <KeyNotes keys={fixer.data.keys} />
      <CheckRow fixer={fixer.data} fix={fix} disabled={disabled} />
      <LibraryUpkeepRow
        kind="fix"
        everyHours={fixer.data.everyHours}
        disabled={!fixer.data.keys.app}
        help="Checks new songs that are not identified yet and fixes the ones it is sure of. The others wait here for you."
      />
    </>
  );
}

const isActive = (operation: { status: string } | null | undefined) =>
  Boolean(operation && ACTIVE_LIBRARY_FILE_STATUSES.has(operation.status));

function EarlierFixes({ fix, disabled }: { fix: Fix | null | undefined; disabled: boolean }) {
  if (!fix) return null;
  return (
    <SettingsGroup title="Earlier fixes">
      <SettingsRow label={`Fixed ${plural(Number(fix.counts.done), "song")}`}>
        <UndoButton fix={fix} disabled={disabled} />
      </SettingsRow>
    </SettingsGroup>
  );
}

export function SongFixPage() {
  const { showError } = useServerSettings();
  const latest = useLiveFileOperation(useLibraryFiles().data?.operation);
  const fixer = useSongFixer();
  const fix = useLiveFileOperation(fixer.data?.operation);
  const disabled = isActive(fix) || isActive(latest);
  return (
    <SettingsPage title="Fix songs" back="Library">
      <SettingsGroup note={FIX_NOTE}>
        <FixerStart fixer={fixer} fix={fix} disabled={disabled} />
      </SettingsGroup>
      {fix ? (
        <SettingsGroup title="Results">
          <LibraryFileOperation
            operation={fix}
            onChanged={refreshLibraryFiles}
            showError={showError}
            action={<FixAction fix={fix} disabled={disabled} />}
          />
        </SettingsGroup>
      ) : null}
      <EarlierFixes fix={fixer.data?.earlier} disabled={disabled} />
    </SettingsPage>
  );
}
