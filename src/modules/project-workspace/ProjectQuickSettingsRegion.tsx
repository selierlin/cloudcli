import { memo } from 'react';

import { QuickSettingsPanel } from '@/modules/quick-settings-panel';
import { useProjectCommandState } from '@/modules/project-workspace/context/ProjectsStateContext';

/** Rendered by ProjectWorkspaceShell to bind this module's project state to the quick-settings-panel module. */
function ProjectQuickSettingsRegion() {
  const { selectedProject } = useProjectCommandState();

  return <QuickSettingsPanel selectedProject={selectedProject} />;
}

export default memo(ProjectQuickSettingsRegion);
