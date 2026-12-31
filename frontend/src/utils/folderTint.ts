import type { CSSProperties } from "react";
import type { FolderColor } from "../../../lib/folderColors.ts";

export const folderTint = (color: FolderColor | null): CSSProperties & Record<string, string> =>
  color ? { "--folder-color": `var(--aurral-folder-${color})` } : {};
