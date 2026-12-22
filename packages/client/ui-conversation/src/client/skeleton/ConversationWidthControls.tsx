import { useCallback, useLayoutEffect } from 'react'
import type { ConversationWidthControlsProps } from '../contract/slots.ts'

/**
 * Publish the main Conversation body's measured inline size on the body itself.
 *
 * The transcript column derives its width from that one measurement: it fills
 * the body up to the side inset its stylesheet keeps, with no drag handles and
 * no stored preference. Fork patch 2026-12-11 — the strips were mis-clicked
 * while selecting transcript text and while pressing the turn rail, so the
 * width axis became read-only (m-note 判据源 = 用户原话「自适应保持最大宽度，
 * 不要可交互」).
 *
 * @param props - Mounted Conversation body.
 * @returns nothing; the component only observes and styles its container.
 */
export function ConversationWidthControls({ container }: ConversationWidthControlsProps) {
  const publishWidth = useCallback((container: HTMLDivElement, column: number): void => {
    // The axis registers this input without inheritance, so it belongs on the body that derives from it.
    container.style.setProperty('--dsh-conversation-column-width', `${column}px`)
  }, [])

  useLayoutEffect(() => {
    if (container === null) return
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        for (const size of entry.borderBoxSize) publishWidth(container, Math.round(size.inlineSize))
      }
    })
    observer.observe(container, { box: 'border-box' })
    publishWidth(container, container.offsetWidth)
    return () => { observer.disconnect() }
  }, [container, publishWidth])

  return null
}
