import type { ReactNode } from 'react';

import { cn } from '@/shared/utils';

type SettingsRowProps = {
  label: string;
  description?: string;
  children: ReactNode;
  className?: string;
  /** Stack the control under the label on narrow screens (for selects that crowd a side-by-side layout). */
  stackOnMobile?: boolean;
};

/** Used by the settings module's appearance, chat, browser-use and tasks tabs to lay out one labelled setting and its control. */
export default function SettingsRow({ label, description, children, stackOnMobile = false, className }: SettingsRowProps) {
  return (
    <div
      className={cn(
        'px-4 py-3 motion-safe:transition-colors hover:bg-muted/50 focus-within:bg-muted/50',
        stackOnMobile
          ? 'flex flex-col items-stretch gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4'
          : 'flex items-center justify-between gap-4',
        className,
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium text-foreground">{label}</div>
        {description && (
          <div className="mt-0.5 text-sm text-muted-foreground">{description}</div>
        )}
      </div>
      <div className={cn('flex-shrink-0', stackOnMobile && 'w-full sm:w-auto')}>{children}</div>
    </div>
  );
}
