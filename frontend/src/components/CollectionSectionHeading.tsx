import type { ReactNode } from "react";

export function collectionSectionView(
  owned: boolean,
  catalog: string | undefined,
  library: string | undefined,
) {
  return {
    catalog,
    library,
    owned: Boolean(library && (owned || !catalog)),
    empty: !catalog && !library,
  };
}

export function CollectionSectionHeading({
  catalog,
  library,
  libraryCount,
  libraryFirst = false,
  owned,
  onChange,
  children,
}: {
  catalog?: string;
  library?: string;
  libraryCount?: number;
  libraryFirst?: boolean;
  owned: boolean;
  onChange: (owned: boolean) => void;
  children?: ReactNode;
}) {
  const choices = [
    catalog && { owned: false, label: catalog },
    library && {
      owned: true,
      label: (
        <>
          {library}
          {libraryCount ? (
            <span className="native-library-count">{libraryCount.toLocaleString()}</span>
          ) : null}
        </>
      ),
    },
  ].filter((choice) => typeof choice === "object");
  if (libraryFirst) choices.reverse();
  return (
    <div className="collection-section-head">
      <h2 className="collection-section-title">
        {choices.length > 1
          ? choices.map((choice) => (
              <button
                key={String(choice.owned)}
                className="collection-section-choice"
                type="button"
                aria-pressed={owned === choice.owned}
                onClick={() => onChange(choice.owned)}
              >
                {choice.label}
              </button>
            ))
          : choices[0]?.label}
      </h2>
      {children}
    </div>
  );
}
