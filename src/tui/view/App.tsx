// The Ink view: finished items into the terminal's scrollback once, and below them a small live
// region (the reply being written, the running step, the card, the queue, the input, the status),
// drawn by the composer, which sizes the region above it to what its own rows leave.
// It reads the store and calls it; it holds no state of the session itself. A list that takes the whole window, and
// the Section, are drawn in the terminal's alternate screen, so leaving it gives the scrollback back; what finishes meanwhile is held
// and printed then.

import { Box, useWindowSize } from 'ink'
import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { cardAside, type Store } from '../store.js'
import { makeTheme, type Theme } from '../theme.js'
import { Composer, sectionOn } from './Composer.js'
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
  /** Turns the alternate screen on or off, the live region erased first; left out, screens are drawn in place. */
  onAlt?: (on: boolean) => void
  /** Filled in on each render: the live region's row widths and the cursor's place in it. */
  frame?: Frame
}

export function App(p: AppProps) {
  const { store, theme, cols: givenCols, rows: givenRows, onRedraw, onAlt, frame } = p
  const state = useSyncExternalStore(store.subscribe, store.get, store.get)
  const seen = cardAside(state)
  const size = useWindowSize()
  const cols = Math.max(1, givenCols ?? size.columns ?? 80)
  const rows = Math.max(1, givenRows ?? size.rows ?? 24)
  const active = useMemo(
    () => (state.theme === 'auto' ? theme : makeTheme(state.theme, theme.depth)),
    [state.theme, theme],
  )
  // The switch is made between two frames: the live region is erased, then the window changes, then the next is drawn.
  // Over a list a card is answered in the session, where the step it holds is, and the list is back after it; the
  // Section shows the card itself. `/wall` opened over the card is on the window, the card behind it.
  const wants =
    !state.exited && ((!!seen.picker?.screen && !seen.card) || sectionOn(seen, cols, rows))
  const [on, setOn] = useState(false)
  useLayoutEffect(() => {
    if (!onAlt || wants === on) return
    onAlt(wants)
    setOn(wants)
  }, [wants, on, onAlt])
  const alt = onAlt ? on : wants
  const printed = useRef(0)
  if (!alt && !(onAlt && wants)) printed.current = state.items.length
  return (
    <Box flexDirection="column">
      <Transcript items={state.items} upTo={printed.current} cols={cols} theme={active} />
      {!state.exited && (
        <Composer
          store={store}
          state={state}
          theme={active}
          cols={cols}
          rows={rows}
          onRedraw={onRedraw}
          frame={frame}
          alt={alt}
          onAlt={alt ? onAlt : undefined}
        />
      )}
    </Box>
  )
}
