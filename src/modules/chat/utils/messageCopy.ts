import { copyTextToClipboard } from '@/shared/utils';

export type MessageCopyFormat = 'text' | 'markdown';

// Converts markdown into readable plain text for "Copy as text".
export function convertMarkdownToPlainText(markdown: string): string {
  let plainText = markdown.replace(/\r\n/g, '\n');
  const codeBlocks: string[] = [];
  plainText = plainText.replace(/```[\w-]*\n([\s\S]*?)```/g, (_match, code: string) => {
    const placeholder = `@@CODEBLOCK${codeBlocks.length}@@`;
    codeBlocks.push(code.replace(/\n$/, ''));
    return placeholder;
  });
  plainText = plainText.replace(/`([^`]+)`/g, '$1');
  plainText = plainText.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '$1');
  plainText = plainText.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1');
  plainText = plainText.replace(/^>\s?/gm, '');
  plainText = plainText.replace(/^#{1,6}\s+/gm, '');
  plainText = plainText.replace(/^[-*+]\s+/gm, '');
  plainText = plainText.replace(/^\d+\.\s+/gm, '');
  plainText = plainText.replace(/(\*\*|__)(.*?)\1/g, '$2');
  plainText = plainText.replace(/(\*|_)(.*?)\1/g, '$2');
  plainText = plainText.replace(/~~(.*?)~~/g, '$1');
  plainText = plainText.replace(/<\/?[^>]+(>|$)/g, '');
  plainText = plainText.replace(/\n{3,}/g, '\n\n');
  plainText = plainText.replace(/@@CODEBLOCK(\d+)@@/g, (_match, index: string) => codeBlocks[Number(index)] ?? '');
  return plainText.trim();
}

/**
 * Copies message content to the clipboard in the requested format.
 *
 * Shared by the standalone copy control and the answer's overflow menu so both
 * offer the same markdown/plain-text conversion.
 */
export async function copyMessageContent(
  content: string,
  format: MessageCopyFormat,
): Promise<boolean> {
  const payload = format === 'markdown' ? content : convertMarkdownToPlainText(content);
  if (!payload.trim()) return false;
  return copyTextToClipboard(payload);
}
