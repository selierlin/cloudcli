import type { LLMProvider } from '@/shared/types';
import AntigravityLogo from '@/shared/ui/AntigravityLogo';
import ClaudeLogo from '@/shared/ui/ClaudeLogo';
import CodexLogo from '@/shared/ui/CodexLogo';
import CursorLogo from '@/shared/ui/CursorLogo';
import DshLogo from '@/shared/ui/DshLogo';
import OpenCodeLogo from '@/shared/ui/OpenCodeLogo';
import OpenclawLogo from '@/shared/ui/OpenclawLogo';
import PiLogo from '@/shared/ui/PiLogo';
import TraeLogo from '@/shared/ui/TraeLogo';
import WorkbuddyLogo from '@/shared/ui/WorkbuddyLogo';
import ZcodeLogo from '@/shared/ui/ZcodeLogo';

type LLMProviderLogoProps = {
  provider?: LLMProvider | string | null;
  className?: string;
};

/** Used by the chat, onboarding, project-workspace, settings and sidebar modules to show which coding agent a session or project belongs to. */
export function LLMProviderLogo({
  provider = 'claude',
  className = 'w-5 h-5',
}: LLMProviderLogoProps) {
  if (provider === 'cursor') {
    return <CursorLogo className={className} />;
  }

  if (provider === 'codex') {
    return <CodexLogo className={className} />;
  }

  if (provider === 'opencode') {
    return <OpenCodeLogo className={className} />;
  }

  if (provider === 'dsh') {
    return <DshLogo className={className} />;
  }

  if (provider === 'workbuddy') {
    return <WorkbuddyLogo className={className} />;
  }

  if (provider === 'pi') {
    return <PiLogo className={className} />;
  }

  if (provider === 'zcode') {
    return <ZcodeLogo className={className} />;
  }

  if (provider === 'omp') {
    // OMP (oh-my-pi) ships no mark of its own; it reuses Pi's, which is also
    // its upstream project.
    return <PiLogo className={className} />;
  }

  if (provider === 'openclaw') {
    return <OpenclawLogo className={className} />;
  }

  if (provider === 'traecli') {
    return <TraeLogo className={className} />;
  }

  if (provider === 'antigravity') {
    return <AntigravityLogo className={className} />;
  }

  return <ClaudeLogo className={className} />;
}
