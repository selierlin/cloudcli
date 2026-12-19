import type {
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';
import {
  ChevronLeft,
  ChevronRight,
  GripVertical,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { QuickSettingsHandleStyle } from '@/shared/types';

type QuickSettingsHandleProps = {
  isOpen: boolean;
  isDragging: boolean;
  /** Panel width while open, so the handle stays glued to the panel's outer edge. */
  openOffset: number;
  style: QuickSettingsHandleStyle;
  onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  onPointerUp: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  onPointerCancel: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  onLostPointerCapture: (event: ReactPointerEvent<HTMLButtonElement>) => void;
};

/** Rendered by QuickSettingsPanelView as the draggable edge handle that opens and closes the drawer. */
export default function QuickSettingsHandle({
  isOpen,
  isDragging,
  openOffset,
  style,
  onClick,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onLostPointerCapture,
}: QuickSettingsHandleProps) {
  const { t } = useTranslation('settings');

  const stateClass = isDragging
    ? 'border-primary/60 ring-2 ring-primary/30'
    : 'border-border hover:bg-muted';
  const cursorClass = isDragging ? 'cursor-grabbing' : 'cursor-pointer';
  const ariaLabel = isDragging
    ? t('quickSettings.dragHandle.dragging')
    : isOpen
      ? t('quickSettings.dragHandle.closePanel')
      : t('quickSettings.dragHandle.openPanel');
  const title = isDragging
    ? t('quickSettings.dragHandle.draggingStatus')
    : t('quickSettings.dragHandle.toggleAndMove');

  // A slim pull-tab on the edge rather than a floating square button: it reads
  // as part of the panel and matches the flat surfaces around it. Hovering
  // swaps the chevron for the grip, so the drag is discoverable without losing
  // the toggle hint the tooltip carries.
  return (
    <button
      type="button"
      onClick={onClick}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onLostPointerCapture}
      className={`group fixed z-50 flex h-12 w-6 ${cursorClass} touch-none items-center justify-center rounded-l-full border border-r-0 bg-background/85 shadow-sm backdrop-blur-sm transition-[background-color,color,border-color,box-shadow] duration-200 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${stateClass}`}
      style={{
        ...style,
        right: isOpen ? openOffset : 0,
        touchAction: 'none',
        WebkitTouchCallout: 'none',
        WebkitUserSelect: 'none',
      }}
      aria-label={ariaLabel}
      aria-expanded={isOpen}
      title={title}
    >
      {isDragging ? (
        <GripVertical className="h-4 w-4 text-primary" />
      ) : (
        <span className="relative flex h-4 w-4 items-center justify-center">
          {isOpen ? (
            <ChevronRight className="h-4 w-4 text-muted-foreground group-hover:hidden" />
          ) : (
            <ChevronLeft className="h-4 w-4 text-muted-foreground group-hover:hidden" />
          )}
          {/* Display swap, not opacity: index.css forces every `group-hover:opacity-100`
              to opacity 1 under `(hover: none)`, which would leave both icons on a phone. */}
          <GripVertical
            aria-hidden="true"
            className="pointer-events-none absolute hidden h-4 w-4 text-muted-foreground group-hover:block"
          />
        </span>
      )}
    </button>
  );
}
