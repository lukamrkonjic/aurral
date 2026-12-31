import { useState, type ComponentProps } from "react";
import { ConfirmModal } from "../../../components/ConfirmModal";
import { DotLoader } from "../../../components/DotLoader";
import { refreshLibraryFiles } from "../../../hooks/useLibraryFileOperation.ts";
import { readApiError } from "../../../utils/api/errors.ts";
import { useServerSettings } from "../SettingsProviders";

// Runs one step of a file operation, optionally after the user confirms it.
export default function LibraryFileButton({
  label,
  busyLabel,
  run,
  failed,
  confirm,
  tone = "secondary",
  disabled = false,
}: {
  label: string;
  busyLabel: string;
  run: () => Promise<unknown>;
  failed: string;
  confirm?: Pick<ComponentProps<typeof ConfirmModal>, "title" | "body" | "confirmLabel"> | null;
  tone?: "primary" | "secondary" | "danger";
  disabled?: boolean;
}) {
  const { showError } = useServerSettings();
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const act = async () => {
    setBusy(true);
    try {
      await run();
      await refreshLibraryFiles();
    } catch (error) {
      showError(readApiError(error).message || failed);
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };
  return (
    <>
      <button
        type="button"
        className={`btn btn-sm btn-${tone}`}
        disabled={disabled || busy}
        onClick={() => (confirm ? setConfirming(true) : void act())}
      >
        {busy ? <DotLoader size="xs" label={null} /> : null}
        {label}
      </button>
      {confirm ? (
        <ConfirmModal
          {...confirm}
          open={confirming}
          tone={tone === "danger" ? "danger" : "primary"}
          busyLabel={busyLabel}
          busy={busy}
          onCancel={() => setConfirming(false)}
          onConfirm={act}
        />
      ) : null}
    </>
  );
}
