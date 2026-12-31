import { acoustidKeys } from "../apiClients/acoustid.ts";
import { isLibraryScanActive } from "../libraryScanWorker.ts";
import { hasNewCopies } from "./duplicates.ts";
import { startAutomaticCheck } from "./operations.ts";
import {
  getActiveLibraryFileOperation,
  type ReviewedKind,
  reviewTouchedAt,
} from "./operationStore.ts";
import { hasNewUnidentifiedSongs } from "./songFix.ts";
import { getLibraryUpkeep, noteUpkeepStarted } from "./upkeepSettings.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const REVIEW_REST_MS = 30 * MINUTE;

// Songs get their right names first, which helps to tell copies apart.
const ORDER: ReviewedKind[] = ["fix", "duplicates"];

function hasWork(kind: ReviewedKind, since: number | null, now: number) {
  if (kind === "duplicates") return hasNewCopies(since, now);
  return Boolean(acoustidKeys().app) && hasNewUnidentifiedSongs(since);
}

function isDue(kind: ReviewedKind, now: number) {
  const { everyHours, startedAt, checkedAt } = getLibraryUpkeep()[kind];
  if (!everyHours || now - startedAt < everyHours * HOUR) return false;
  const touchedAt = reviewTouchedAt(kind);
  if (touchedAt !== null && now - touchedAt < REVIEW_REST_MS) return false;
  return hasWork(kind, checkedAt, now);
}

// Starts at most one check, and only when no other file work is going on.
export async function runLibraryUpkeep(now = Date.now()) {
  if (getActiveLibraryFileOperation() || isLibraryScanActive()) return;
  const kind = ORDER.find((candidate) => isDue(candidate, now));
  if (!kind) return;
  await startAutomaticCheck(kind, getLibraryUpkeep()[kind].checkedAt);
  noteUpkeepStarted(kind, now);
}
