import { describe, expect, it } from 'vitest'
import type { ContentBlock } from '../src/index.ts'
import { CallId, contentHasImage, visibleCrossSessionText } from '../src/index.ts'

describe('content helpers', () => {
  it('detects direct and nested images', () => {
    expect(contentHasImage([{ type: 'text', text: 'no image' }])).toBe(false)
    expect(contentHasImage([{ type: 'image', attachment: {} as never }])).toBe(true)
    expect(contentHasImage([{
      type: 'tool-result',
      toolCallId: CallId('nested-image'),
      content: [{ type: 'image', attachment: {} as never }],
    }])).toBe(true)
  })

  it('keeps visible text and coarse markers without hidden payloads', () => {
    const content: ContentBlock[] = [
      { type: 'text', text: 'hello' },
      { type: 'text', text: '   ' },
      { type: 'reasoning', text: 'private reasoning' },
      {
        type: 'tool-call',
        id: CallId('secret-call-id'),
        name: 'read',
        arguments: '{"path":"private.txt"}',
      },
      {
        type: 'tool-result',
        toolCallId: CallId('secret-call-id'),
        content: [
          { type: 'text', text: 'private tool output' },
          { type: 'image', attachment: {} as never },
        ],
      },
      { type: 'image', attachment: {} as never },
      { type: 'future-private-block', payload: 'private future payload' } as never,
    ]

    const visible = visibleCrossSessionText(content)

    expect(visible).toBe('hello\n[tool-call read]\n[image]')
    for (const privateText of [
      'private reasoning',
      'secret-call-id',
      'private.txt',
      'private tool output',
      'private future payload',
    ]) {
      expect(visible).not.toContain(privateText)
    }
  })
})
