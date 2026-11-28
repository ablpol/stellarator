import { describe, expect, test } from 'vitest'
import { citedFiles, serverToolCost, streamedItem } from '../../src/engine/server-items.js'

describe('server item helpers', () => {
  test('citedFiles finds files in a shell item and in message annotations, each once', () => {
    const shell = {
      type: 'openrouter:shell',
      container_id: 'c1',
      files: [
        {
          type: 'container_file_citation',
          container_id: 'c1',
          file_id: 'cfile_a',
          filename: 'out/a/motion.mp4',
        },
        { file_id: 'cfile_b', filename: 'out/a/poster.jpg' },
      ],
    }
    const message = {
      type: 'message',
      content: [
        {
          type: 'output_text',
          annotations: [
            {
              type: 'container_file_citation',
              containerId: 'c1',
              fileId: 'cfile_a',
              filename: 'out/a/motion.mp4',
            },
          ],
        },
      ],
    }
    expect(citedFiles([shell, message])).toEqual([
      { fileId: 'cfile_a', filename: 'out/a/motion.mp4', containerId: 'c1' },
      { fileId: 'cfile_b', filename: 'out/a/poster.jpg', containerId: null },
    ])
    expect(citedFiles({ type: 'openrouter:shell' })).toEqual([])
    expect(citedFiles('text')).toEqual([])
  })

  test('serverToolCost reads server_tool_cost, or the gap between cost and the inference cost', () => {
    expect(
      serverToolCost({ usage: { cost: 0.0035, cost_details: { server_tool_cost: 0.003 } } }),
    ).toBe(0.003)
    expect(
      serverToolCost({
        usage: { cost: 0.00345825, cost_details: { upstream_inference_cost: 0.00045825 } },
      }),
    ).toBe(0.003)
    expect(serverToolCost({ usage: {} })).toBeUndefined()
  })

  test('streamedItem unwraps an item the SDK did not know', () => {
    expect(streamedItem({ isUnknown: true, raw: { type: 'openrouter:shell' } })).toEqual({
      type: 'openrouter:shell',
    })
    expect(streamedItem({ type: 'message' })).toEqual({ type: 'message' })
  })
})
