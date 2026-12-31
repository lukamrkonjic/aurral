import { useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  DndContext,
  DragOverlay,
  KeyboardCode,
  KeyboardSensor,
  MeasuringStrategy,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type Announcements,
  type CollisionDetection,
  type DragMoveEvent,
  type KeyboardCoordinateGetter,
  type Modifier,
} from "@dnd-kit/core";
import {
  isFolderRow,
  OUTSIDE_FOLDERS,
  sidebarDrop,
  type SidebarDrop,
  type SidebarRow,
} from "../utils/sidebarFolders";
import { Folder, ListMusic } from "./icons";
import { swallowClickAfterPointerDrag } from "./SortableList";

export type SidebarDragState = { activeId: string | null; drop: SidebarDrop | null };

const IDLE: SidebarDragState = { activeId: null, drop: null };
const MEASURING = { droppable: { strategy: MeasuringStrategy.Always } };

// The tag sits beside the pointer so it never covers the row underneath.
const besidePointer: Modifier = ({ activatorEvent, activeNodeRect, transform }) => {
  if (!(activatorEvent instanceof PointerEvent) || !activeNodeRect) return transform;
  return {
    ...transform,
    x: transform.x + activatorEvent.clientX - activeNodeRect.left + 14,
    y: transform.y + activatorEvent.clientY - activeNodeRect.top + 10,
  };
};
const TAG_MODIFIERS = [besidePointer];

const rowUnderPointer: CollisionDetection = ({
  pointerCoordinates,
  collisionRect,
  droppableRects,
  droppableContainers,
}) => {
  const y = pointerCoordinates?.y ?? collisionRect.top + collisionRect.height / 2;
  const [nearest] = droppableContainers
    .flatMap((droppableContainer) => {
      const rect = droppableRects.get(droppableContainer.id);
      if (!rect) return [];
      const value = Math.max(rect.top - y, y - rect.bottom, 0);
      const ratio = Math.min(1, Math.max(0, (y - rect.top) / (rect.height || 1)));
      return [{ id: droppableContainer.id, data: { droppableContainer, value, ratio } }];
    })
    .sort((left, right) => left.data.value - right.data.value);
  return nearest ? [nearest] : [];
};

export function useSidebarRowDrag(
  id: string,
  depth: number,
  { activeId, drop }: SidebarDragState,
  disabled = false,
) {
  const draggable = useDraggable({ id, disabled });
  const { setNodeRef: setDropRef } = useDroppable({ id });
  const place = drop?.id === id ? ` is-drop-${drop.at}` : "";
  const style: CSSProperties & { "--sidebar-depth": number } = { "--sidebar-depth": depth };
  return {
    ...draggable,
    ref: (node: HTMLElement | null) => {
      draggable.setNodeRef(node);
      setDropRef(node);
    },
    className: `${place}${activeId === id ? " is-dragging" : ""}`,
    style,
  };
}

function OutsideFolders({ active }: { active: boolean }) {
  const { setNodeRef } = useDroppable({ id: OUTSIDE_FOLDERS });
  return (
    <div ref={setNodeRef} className={`sidebar-outside${active ? " is-drop-into" : ""}`}>
      Move out of folder
    </div>
  );
}

export function SidebarDragList<T>({
  rows,
  onDrag,
  onDrop,
  children,
}: {
  rows: SidebarRow<T>[];
  onDrag: (id: string | null) => void;
  onDrop: (id: string, drop: SidebarDrop) => void;
  children: (state: SidebarDragState) => ReactNode;
}) {
  const [state, setState] = useState(IDLE);
  const active = rows.find(({ id }) => id === state.activeId);
  const nested = active && (isFolderRow(active) ? active.folder.parent : active.folder);

  const nextStop: KeyboardCoordinateGetter = (
    event,
    { active: dragged, context, currentCoordinates },
  ) => {
    const step = { [KeyboardCode.Down]: 1, [KeyboardCode.Up]: -1 }[event.code];
    const { collisionRect, droppableRects } = context;
    if (!step || !collisionRect) return undefined;
    event.preventDefault();
    const half = collisionRect.height / 2;
    const from = collisionRect.top + half;
    const stops = [...rows.map(({ id }) => id), OUTSIDE_FOLDERS].flatMap((id) => {
      const rect = droppableRects.get(id);
      const row = rows.find((entry) => entry.id === id);
      if (!rect || id === dragged) return [];
      const besideRow = step > 0 ? 0.9 : 0.1;
      const y = rect.top + rect.height * (row && !isFolderRow(row) ? besideRow : 0.5);
      return (y - from) * step > 1 ? [y] : [];
    });
    if (stops.length === 0) return undefined;
    const y = step > 0 ? Math.min(...stops) : Math.max(...stops);
    return { x: currentCoordinates.x, y: y - half };
  };

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: nextStop,
      keyboardCodes: {
        start: [KeyboardCode.Space],
        cancel: [KeyboardCode.Esc],
        end: [KeyboardCode.Space, KeyboardCode.Enter, KeyboardCode.Tab],
      },
    }),
  );

  const nameOf = (id: string | number) => rows.find((row) => row.id === id)?.name ?? "Playlist";
  const dropOf = ({ active: dragged, collisions }: DragMoveEvent) => {
    const over = collisions?.[0];
    return over
      ? sidebarDrop(rows, String(dragged.id), String(over.id), Number(over.data?.ratio ?? 0.5))
      : null;
  };
  const describe = (drop: SidebarDrop | null) => {
    if (!drop) return "back where it was";
    if (drop.id === OUTSIDE_FOLDERS) return "outside folders";
    return `${drop.at} ${nameOf(drop.id)}`;
  };
  const announcements: Announcements = {
    onDragStart: ({ active: dragged }) => `Picked up ${nameOf(dragged.id)}.`,
    onDragOver: () => undefined,
    onDragEnd: ({ active: dragged }) => `${nameOf(dragged.id)} dropped ${describe(state.drop)}.`,
    onDragCancel: ({ active: dragged }) => `Move cancelled. ${nameOf(dragged.id)} stays put.`,
  };

  const finish = () => {
    setState(IDLE);
    onDrag(null);
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={rowUnderPointer}
      measuring={MEASURING}
      accessibility={{ announcements }}
      onDragStart={(event) => {
        swallowClickAfterPointerDrag(event);
        const activeId = String(event.active.id);
        setState({ activeId, drop: null });
        onDrag(activeId);
      }}
      onDragMove={(event) => {
        const drop = dropOf(event);
        setState((current) =>
          current.drop?.id === drop?.id && current.drop?.at === drop?.at
            ? current
            : { ...current, drop },
        );
      }}
      onDragEnd={(event) => {
        const drop = dropOf(event);
        finish();
        if (drop) onDrop(String(event.active.id), drop);
      }}
      onDragCancel={finish}
    >
      {children(state)}
      {nested ? <OutsideFolders active={state.drop?.id === OUTSIDE_FOLDERS} /> : null}
      <span className="sr-only" aria-live="assertive">
        {active ? `${active.name}: ${describe(state.drop)}.` : null}
      </span>
      {createPortal(
        <DragOverlay dropAnimation={null} modifiers={TAG_MODIFIERS} className="sidebar-drag">
          {active ? (
            <span className="sidebar-drag__tag">
              {isFolderRow(active) ? (
                <Folder aria-hidden="true" />
              ) : (
                <ListMusic aria-hidden="true" />
              )}
              <span>{active.name}</span>
            </span>
          ) : null}
        </DragOverlay>,
        document.body,
      )}
    </DndContext>
  );
}
