import type { KeyboardEvent } from "react";
import { Search, X } from "./icons";
import TooltipButton from "./TooltipButton";

export function SearchField({
  value,
  label,
  className = "",
  autoFocus,
  onChange,
  onKeyDown,
}: {
  value: string;
  label: string;
  className?: string;
  autoFocus?: boolean;
  onChange: (value: string) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
}) {
  return (
    <label className={`native-library-search${className ? ` ${className}` : ""}`}>
      <Search aria-hidden="true" />
      <input
        type="search"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={onKeyDown}
        placeholder={label}
        aria-label={label}
        autoFocus={autoFocus}
      />
      {value && (
        <TooltipButton onClick={() => onChange("")} label="Clear search" className="btn">
          <X aria-hidden="true" />
        </TooltipButton>
      )}
    </label>
  );
}
