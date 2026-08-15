/** Content-block structure helpers. @module @deepseek-ai/dsh-llm/content */

import type { ContentBlock } from './types.ts'

/**
 * True when typed model content contains an image block, walking nested
 * tool-result content. This is the one recursive image walk shared by every
 * image policy (capability gating, text-only serialization, compaction
 * survey), so a consumer cannot silently diverge on nesting depth.
 * @param content - typed model content blocks.
 * @returns whether any nested block is an image.
 */
export function contentHasImage(content: readonly ContentBlock[]): boolean {
  return content.some(block => block.type === 'image'
    || (block.type === 'tool-result' && contentHasImage(block.content)))
}

/**
 * Reduce content crossing into another Session to visible text. Reasoning,
 * tool-result payloads, tool-call arguments and image data stay in the source
 * Session; tool names and image presence remain as coarse markers.
 * @param content - typed content blocks from the source Session.
 * @returns newline-separated visible text, or an empty string when none exists.
 */
export function visibleCrossSessionText(content: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of content) {
    if (block.type === 'text') {
      if (block.text.trim() !== '') parts.push(block.text)
    } else if (block.type === 'tool-call') {
      parts.push(`[tool-call ${block.name}]`)
    } else if (block.type === 'image') {
      parts.push('[image]')
    }
    // Reasoning, tool results, and merge-extended blocks fail closed.
  }
  return parts.join('\n').trim()
}
