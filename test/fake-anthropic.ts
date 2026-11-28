// A Messages API stream as Anthropic sends it, for the tests that run the built command against a fake of it.

type Json = Record<string, unknown>

/** One Messages API stream: a text block or a tool_use block, with usage that has a price. */
export function messageStream(block: { text: string } | { tool: string; input: Json }): string {
  const event = (data: Json) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`
  const usage = {
    input_tokens: 200,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 800,
    output_tokens: 1,
  }
  const start =
    'text' in block
      ? { type: 'text', text: '' }
      : {
          type: 'tool_use',
          id: `toolu_${Math.random().toString(36).slice(2)}`,
          name: block.tool,
          input: {},
        }
  const delta =
    'text' in block
      ? { type: 'text_delta', text: block.text }
      : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
  return [
    event({
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-haiku-5-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    }),
    event({ type: 'content_block_start', index: 0, content_block: start }),
    event({ type: 'content_block_delta', index: 0, delta }),
    event({ type: 'content_block_stop', index: 0 }),
    event({
      type: 'message_delta',
      delta: { stop_reason: 'text' in block ? 'end_turn' : 'tool_use', stop_sequence: null },
      usage: { output_tokens: 30 },
    }),
    event({ type: 'message_stop' }),
  ].join('')
}
