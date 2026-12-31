import { ChevronDown } from "./icons";
import { groupMenuItems, LibraryItemMenu } from "./LibraryItemMenu";
import type { SelectOption } from "./Select";

export function SortMenu({
  label,
  options,
  sort,
  direction,
  onChange,
}: {
  label: string;
  options: SelectOption<string>[];
  sort: string;
  direction: string;
  onChange: (sort: string, direction: string) => void;
}) {
  const reverse = direction === "desc";
  const current = options.find((option) => option.value === sort);
  return (
    <LibraryItemMenu
      label={label}
      align="start"
      triggerClassName="native-library-order"
      triggerLabel={label + " by " + current?.label + (reverse ? ", reversed" : "")}
      triggerIcon={
        <>
          {current?.label}
          <ChevronDown
            className={reverse ? "artist-chevron--open" : undefined}
            aria-hidden="true"
          />
        </>
      }
      items={groupMenuItems(
        options.map((option) => ({
          id: option.value,
          label: option.label,
          radio: true,
          selected: option.value === sort,
          onSelect: () => onChange(option.value, direction),
        })),
        [
          {
            id: "reverse",
            label: "Reverse order",
            checked: reverse,
            onSelect: () => onChange(sort, reverse ? "asc" : "desc"),
          },
        ],
      )}
    />
  );
}
