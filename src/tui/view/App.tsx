// The Ink view: finished items into the terminal's scrollback once, and below them a small live
// region (the reply being written, the running step, the card, the queue, the input, the status),
// drawn by the composer, which sizes the region above it to what its own rows leave.
// It reads the store and calls it; it holds no state of the session itself.

import { Box, useWindowSize } from 'ink'
import { useMemo, useSyncExternalStore } from 'react'
import type { Store } from '../store.js'
import { makeTheme, type Theme } from '../theme.js'
import { Composer } from './Composer.js'
import type { Frame } from './Spans.js'
import { Transcript } from './Transcript.js'

export interface AppProps {
  store: Store
  /** The theme the terminal was found to have; the store's `theme` overrides its scheme. */
  theme: Theme
  /** The terminal's size; a render test gives it, a terminal reports it. */
  cols?: number
  rows?: number
  /** ctrl+l: draw the live region again from scratch. */
  onRedraw?: () => void
  /** Filled in on each render: the live region's row widths and the cursor's place in it. */
  frame?: Frame
}

export function App({ store, theme, cols: givenCols, rows: givenRows, onRedraw, frame }: AppProps) {
  const state = useSyncExternalStore(store.subscribe, store.get, store.get)
  const size = useWindowSize()
  const cols = Math.max(1, givenCols ?? size.columns ?? 80)
  const rows = Math.max(1, givenRows ?? size.rows ?? 24)
  const active = useMemo(
    () => (state.theme === 'auto' ? theme : makeTheme(state.theme, theme.depth)),
    [state.theme, theme],
  )
  return (
    <Box flexDirection="column">
      <Transcript items={state.items} cols={cols} theme={active} />
      {!state.exited && (
        <Composer
          store={store}
          state={state}
          theme={active}
          cols={cols}
          rows={rows}
          onRedraw={onRedraw}
          frame={frame}
        />
      )}
    </Box>
  )
}
