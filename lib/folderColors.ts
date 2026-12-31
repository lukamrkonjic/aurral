export const FOLDER_COLORS = [
  "red",
  "orange",
  "yellow",
  "green",
  "teal",
  "blue",
  "violet",
  "pink",
] as const;

export type FolderColor = (typeof FOLDER_COLORS)[number];

export const isFolderColor = (value: unknown): value is FolderColor =>
  FOLDER_COLORS.some((color) => color === value);
