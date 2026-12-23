import { memo } from 'react';

import { QuickSettingsPanel } from '@/modules/quick-settings-panel';
import { useProjectCommandState, useProjectSidebarState } from '@/modules/project-workspace/context/ProjectsStateContext';

/** Rendered by ProjectWorkspaceShell to bind this module's project state to the quick-settings-panel module. */
function ProjectQuickSettingsRegion() {
  const { selectedProject } = useProjectCommandState();

  const { sidebarSharedProps } = useProjectSidebarState();
  return <QuickSettingsPanel selectedProject={selectedProject} settingsOpen={sidebarSharedProps.showSettings} />;
}

export default memo(ProjectQuickSettingsRegion);
