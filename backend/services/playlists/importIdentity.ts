import { playlistSourceKey, playlistSource } from "../../../lib/importProviders.ts";
import { dbOps } from "../../db/helpers/index.ts";
import type { ImportedPlaylists } from "../../db/helpers/settings.ts";
import { playlistOperationQueue } from "../jobs/queues.ts";
import { flowPlaylistConfig } from "./flowPlaylistConfig.ts";

type ImportIdentity = {
  provider: string;
  externalId: string;
  externalUsername?: string | null;
};

const account = (username: string | null | undefined) =>
  String(username ?? "")
    .trim()
    .toLowerCase();

export const importIdentityKey = (
  ownerUserId: number,
  { provider, externalId, externalUsername }: ImportIdentity,
) => {
  const source = playlistSource(provider, externalId.trim());
  return [
    "import",
    source.provider,
    ownerUserId,
    source.externalId,
    account(externalUsername),
  ].join(":");
};

// A synced mirror of the source playlist. A one-time copy keeps no source, so importing one twice is allowed.
export const findImportedPlaylist = (ownerUserId: number | null, identity: ImportIdentity) =>
  flowPlaylistConfig
    .getStaticPlaylistsOwnedByUser(ownerUserId)
    .find(
      ({ importSource }) =>
        importSource?.syncEnabled === true &&
        importSource.externalId &&
        playlistSourceKey(importSource.provider, importSource.externalId) ===
          playlistSourceKey(identity.provider, identity.externalId.trim()) &&
        account(importSource.externalUsername) === account(identity.externalUsername),
    ) ?? null;

type RememberedImport = ImportedPlaylists[string];
type ImportedFrom = Pick<ImportIdentity, "provider" | "externalId">;

const stillThere = ({ playlistId, operationId }: RememberedImport) =>
  flowPlaylistConfig.getStaticPlaylist(playlistId) !== null ||
  ["pending", "running"].includes(playlistOperationQueue.getJob(operationId)?.state ?? "");

const sourceKey = ({ provider, externalId }: ImportedFrom) =>
  playlistSourceKey(provider, externalId.trim());

/** Notes which source a one-time copy came from, so importing everything can skip it. */
export function rememberImport(userId: number, source: ImportedFrom, imported: RememberedImport) {
  const kept = Object.entries(dbOps.getUserImportedPlaylists(userId)).filter(([, entry]) =>
    stillThere(entry),
  );
  dbOps.setUserImportedPlaylists(userId, {
    ...Object.fromEntries(kept),
    [sourceKey(source)]: imported,
  });
}

export function hasImported(userId: number, source: ImportedFrom) {
  if (findImportedPlaylist(userId, source)) return true;
  const imported = dbOps.getUserImportedPlaylists(userId)[sourceKey(source)];
  return imported !== undefined && stillThere(imported);
}
