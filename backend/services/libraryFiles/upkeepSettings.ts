import * as v from "valibot";
import { dbOps } from "../../db/helpers/index.ts";
import type { ReviewedKind } from "./operationStore.ts";

const SETTING = "libraryUpkeep";
export const UPKEEP_HOURS = [0, 24, 7 * 24] as const;
export type UpkeepHours = (typeof UPKEEP_HOURS)[number];

const taskSchema = v.object({
  everyHours: v.optional(v.picklist(UPKEEP_HOURS), 0),
  startedAt: v.optional(v.number(), 0),
  checkedAt: v.optional(v.nullable(v.number()), null),
});
const upkeepSchema = v.object({
  fix: v.optional(taskSchema, {}),
  duplicates: v.optional(taskSchema, {}),
});
type UpkeepTask = v.InferOutput<typeof taskSchema>;

export const getLibraryUpkeep = () =>
  dbOps.getJSONSetting(SETTING, upkeepSchema) ?? v.parse(upkeepSchema, {});

function saveTask(kind: ReviewedKind, change: Partial<UpkeepTask>) {
  const upkeep = getLibraryUpkeep();
  dbOps.setJSONSetting(SETTING, { ...upkeep, [kind]: { ...upkeep[kind], ...change } });
}

// Turning a check on looks at the whole Library once. After that it looks only
// at what is new.
export function setLibraryUpkeep(kind: ReviewedKind, everyHours: UpkeepHours) {
  const wasOff = getLibraryUpkeep()[kind].everyHours === 0;
  saveTask(kind, { everyHours, ...(wasOff && { startedAt: 0, checkedAt: null }) });
}

export const noteUpkeepStarted = (kind: ReviewedKind, startedAt: number) =>
  saveTask(kind, { startedAt });

export const noteLibraryChecked = (kind: ReviewedKind, checkedAt: number) =>
  saveTask(kind, { checkedAt });
