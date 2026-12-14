import {
  buildAcpPromptBlocks,
  isAcpImageRejection,
  type AcpPromptOptions,
} from '@/modules/providers/shared/acp/acp-prompt.js';

/**
 * DSH's ACP prompt builder.
 *
 * The block construction is shared with every ACP provider; this adapter keeps
 * DSH's call site and option name stable.
 *
 * Consumers: `dsh-runtime.provider.ts` (the `run()` turn it sends over ACP).
 */
export type DshPromptOptions = AcpPromptOptions;

/**
 * Builds the `session/prompt` payload for one DSH turn: the user's text, then
 * the attachments in the order the composer listed them.
 *
 * Consumers: `dsh-runtime.provider.ts`.
 */
export async function buildDshPromptBlocks(
  command: string,
  attachments: unknown,
  cwd: string,
  options: DshPromptOptions = { inlineImages: true },
) {
  return buildAcpPromptBlocks(command, attachments, cwd, options);
}

export { isAcpImageRejection };
