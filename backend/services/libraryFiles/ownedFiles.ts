import path from "node:path";
import { isPathInsideRoot, resolveDownloadRoot } from "../downloadPaths.ts";
import { libraryFolderOwner, readOnlyFolderPaths } from "../libraryFolders.ts";

// The files Aurral may change: those in the Library folder and in none of the
// read-only folders.
export function keepOwnedFiles<File extends { path: string }>(files: File[]) {
  const root = path.resolve(resolveDownloadRoot());
  const readOnlyRoots = readOnlyFolderPaths();
  return files.filter(
    (file) =>
      isPathInsideRoot(path.resolve(file.path), root) &&
      libraryFolderOwner(file.path, { downloadRoot: root, readOnlyRoots }) === "aurral",
  );
}

// A file dated in the future would count as new forever.
export const isNewerThan = (
  { created_at, mtime_ms }: { created_at: number; mtime_ms: number | null },
  since: number | null,
) =>
  since === null ||
  created_at > since ||
  (mtime_ms !== null && mtime_ms > since && mtime_ms <= Date.now());
