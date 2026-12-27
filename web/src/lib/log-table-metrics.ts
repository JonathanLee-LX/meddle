/** Dense B-layout row height at 100% zoom (~20–22px → ~28–32 rows @ ~700px). */
export const LOG_ROW_HEIGHT = 22
/**
 * Two-line card at 100% zoom: method/status line plus a truncated URL line.
 * Scaled with the same zoom factor as the dense row so --app-scale stays in step.
 */
export const LOG_CARD_ROW_HEIGHT = 52

export function scaledLogRowHeight(zoom: number, cards = false) {
  return (cards ? LOG_CARD_ROW_HEIGHT : LOG_ROW_HEIGHT) * zoom
}
