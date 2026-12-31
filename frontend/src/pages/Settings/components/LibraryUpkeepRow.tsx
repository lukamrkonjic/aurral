import { useState } from "react";
import { parseResponse, type InferRequestType } from "hono/client";
import { Select } from "../../../components/Select";
import { useAuth } from "../../../contexts/AuthContext";
import { refreshLibraryFiles } from "../../../hooks/useLibraryFileOperation.ts";
import { libraryFilesClient } from "../../../utils/api/clients/libraryFiles.ts";
import { readApiError } from "../../../utils/api/errors.ts";
import { SettingsRow } from "../SettingsLayout";
import { useServerSettings } from "../SettingsProviders";

type Upkeep = InferRequestType<typeof libraryFilesClient.files.upkeep.$put>["json"];

const CHOICES: { value: Upkeep["everyHours"]; label: string }[] = [
  { value: 0, label: "Off" },
  { value: 24, label: "Every day" },
  { value: 168, label: "Every week" },
];

export default function LibraryUpkeepRow({
  kind,
  everyHours,
  help,
  disabled = false,
}: Upkeep & { help: string; disabled?: boolean }) {
  const { hasFeature } = useAuth();
  const { showError } = useServerSettings();
  const [saving, setSaving] = useState<Upkeep["everyHours"] | null>(null);
  if (!hasFeature("libraryUpkeep")) return null;
  const choose = async (value: Upkeep["everyHours"]) => {
    setSaving(value);
    try {
      await parseResponse(
        libraryFilesClient.files.upkeep.$put({ json: { kind, everyHours: value } }),
      );
      await refreshLibraryFiles();
    } catch (error) {
      showError(readApiError(error).message || "Aurral could not save that. Try again.");
    } finally {
      setSaving(null);
    }
  };
  const id = `library-upkeep-${kind}`;
  return (
    <SettingsRow label="Run automatically" htmlFor={id} help={help}>
      <Select
        id={id}
        value={saving ?? everyHours}
        onChange={choose}
        options={CHOICES}
        disabled={disabled || saving !== null}
      />
    </SettingsRow>
  );
}
