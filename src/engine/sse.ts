/** The joined `data:` lines of one event block, or undefined for a comment-only block. */
function dataOf(block: string): string | undefined {
  const lines: string[] = []
  for (const line of block.split('\n')) {
    if (!line.startsWith('data:')) continue
    const value = line.slice(5)
    lines.push(value.startsWith(' ') ? value.slice(1) : value)
  }
  return lines.length > 0 ? lines.join('\n') : undefined
}

/**
 * The `data:` payloads of a `text/event-stream` body, in order. Comment lines (OpenRouter's
 * `: OPENROUTER PROCESSING` keep-alives) are skipped and `[DONE]` ends the stream. When
 * `signal` aborts, the pending read is cancelled and the abort reason is thrown.
 */
export async function* readSseData(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const cancel = () => {
    reader.cancel().catch(() => {})
  }
  signal?.addEventListener('abort', cancel, { once: true })
  let buffer = ''
  try {
    for (;;) {
      signal?.throwIfAborted()
      const { done, value } = await reader.read()
      signal?.throwIfAborted()
      buffer = (buffer + (done ? decoder.decode() : decoder.decode(value, { stream: true })))
        .replace(/\r\n/g, '\n')
        .replace(/\r(?=.)/gs, '\n')
      let end = buffer.indexOf('\n\n')
      while (end !== -1) {
        const data = dataOf(buffer.slice(0, end))
        buffer = buffer.slice(end + 2)
        if (data === '[DONE]') return
        if (data !== undefined) yield data
        end = buffer.indexOf('\n\n')
      }
      if (done) {
        const data = dataOf(buffer)
        if (data !== undefined && data !== '[DONE]') yield data
        return
      }
    }
  } finally {
    signal?.removeEventListener('abort', cancel)
    reader.cancel().catch(() => {})
  }
}
