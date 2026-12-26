import type { ReactNode } from 'react';

import { SETTING_GROUP_CLASS } from '@/shared/constants';

type QuickSettingsSectionProps = {
  title: string;
  children: ReactNode;
  className?: string;
};

/** Rendered by QuickSettingsContent to group related preference rows under a heading. */
export default function QuickSettingsSection({
  title,
  children,
  className = '',
}: QuickSettingsSectionProps) {
  return (
    <div className={`space-y-2 ${className}`}>
      <h4 className="px-1 text-xs font-semibold text-muted-foreground">
        {title}
      </h4>
      <div className={SETTING_GROUP_CLASS}>{children}</div>
    </div>
  );
}
