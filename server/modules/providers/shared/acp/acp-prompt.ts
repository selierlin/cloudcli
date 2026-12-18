import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  isAllowedImageSourcePath,
  normalizeAttachmentDescriptors,
  resolveImageAbsolutePath,
  resolveImageMediaType,
  type ChatAttachmentDescriptor,
} from '@/shared/image-attachments.js';

import { AcpRequestError, type AcpPromptBlock } from './acp.client.js';

// ---------- ACP prompt content blocks ----------
//
// Every ACP provider sends the same shape: the user's text, then attachments.
// Images become inline base64 blocks; anything else becomes a `resource_link`
// path reference, which the server renders into the prompt itself. Inline
// `resource` blocks are refused by the bridges this repo drives.
//
// Files are read only from the upload store or the run's working directory,
// checked again after following symlinks — the same trust boundary the other
// provider adapters apply.

/** Media types the ACP bridges decode into an inline image block. */
const ACP_IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export type AcpPromptOptions = {
  /** Inline image bytes; `false` sends every attachment as a path reference. */
  inlineImages: boolean;
};

/**
 * Resolves an attachment to the path the model will see, enforcing the trust
 * boundary described above.
 */
const resolveTrustedPath = async (
  descriptor: ChatAttachmentDescriptor,
  cwd: string,
): Promise<{ path: string; name: string } | null> => {
  const resolvedPath = resolveImageAbsolutePath(cwd, descriptor.path);
  if (!isAllowedImageSourcePath(resolvedPath, cwd)) {
    console.warn(`[ACP] Refusing to send attachment outside allowed roots: ${descriptor.path}`);
    return null;
  }
  let canonicalPath: string;
  try {
    canonicalPath = await realpath(resolvedPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[ACP] Dropping attachment that is not readable: ${descriptor.path} (${message})`);
    return null;
  }
  if (!isAllowedImageSourcePath(canonicalPath, cwd)) {
    console.warn(`[ACP] Refusing to send symlinked attachment outside allowed roots: ${descriptor.path}`);
    return null;
  }
  return { path: canonicalPath, name: descriptor.name ?? path.basename(canonicalPath) };
};

/** Reads one image into a block, or returns null when it cannot be inlined. */
const readInlineImage = async (
  canonicalPath: string,
  mediaType: string,
): Promise<AcpPromptBlock | null> => {
  try {
    const bytes = await readFile(canonicalPath);
    return { type: 'image', mimeType: mediaType, data: bytes.toString('base64') };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[ACP] Failed to read image ${canonicalPath}: ${message}`);
    return null;
  }
};

/**
 * Builds the `session/prompt` payload for one turn: the user's text, then the
 * attachments in the order the composer listed them.
 *
 * Consumers: the DSH and TRAE CLI runtimes.
 */
export async function buildAcpPromptBlocks(
  command: string,
  attachments: unknown,
  cwd: string,
  options: AcpPromptOptions = { inlineImages: true },
): Promise<AcpPromptBlock[]> {
  const blocks: AcpPromptBlock[] = [{ type: 'text', text: command }];

  for (const descriptor of normalizeAttachmentDescriptors(attachments)) {
    if (!descriptor.path.trim()) {
      continue;
    }
    const trusted = await resolveTrustedPath(descriptor, cwd);
    if (!trusted) {
      continue;
    }

    const mediaType = resolveImageMediaType(descriptor);
    if (options.inlineImages && mediaType && ACP_IMAGE_MEDIA_TYPES.has(mediaType)) {
      const image = await readInlineImage(trusted.path, mediaType);
      if (image) {
        blocks.push(image);
        continue;
      }
    }

    blocks.push({ type: 'resource_link', name: trusted.name, uri: pathToFileURL(trusted.path).href });
  }

  return blocks;
}

/**
 * True when the ACP child refused the turn because of the image blocks.
 *
 * A bridge may advertise image support from a connection-level default while
 * the selected model rejects images at prompt time. Retrying as path
 * references is safe: admission runs before the message is queued, so a
 * rejected prompt leaves the session unchanged.
 *
 * Consumers: the DSH runtime, deciding whether to retry a turn with path
 * references instead of inline images.
 */
export function isAcpImageRejection(error: unknown): boolean {
  if (!(error instanceof AcpRequestError)) {
    return false;
  }
  // Only the bridge's own admission/decoding refusals: those are fixable by
  // re-sending the attachment as a path. A model-side rejection ("this model
  // cannot read images") would fail the retry too, so it must not match.
  // DSH 0.3 moved the handshake capability refusal to "inline image prompts
  // were not advertised by this connection".
  return /does not declare image input|image data must be|image prompts? are not supported|inline image prompts were not advertised by this connection/i.test(
    `${error.message} ${error.details ?? ''}`,
  );
}
