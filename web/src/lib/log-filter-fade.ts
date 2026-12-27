/** Used when chip boxes cannot be measured (tests without layout). */
export const CHIP_FADE_FALLBACK_PX = 24
/** Minimum fade when more chips exist but the clip falls in a hairline gap. */
export const CHIP_FADE_MIN_PX = 12

export interface ChipBox {
  left: number
  right: number
}

export interface ChipFadeInsets {
  leftInset: number
  rightInset: number
  /** Gradient length on the outer side of a covered chip. The rest of the inset is solid. */
  leftFade: number
  rightFade: number
}

/**
 * Resting clip for one horizontal chip row.
 * A chip that straddles the scrollport is covered from its own left edge, so the
 * label is not left half-visible. The fade itself sits in the gap before that chip.
 */
export function resolveChipFade(input: {
  scrollLeft: number
  clientWidth: number
  scrollWidth: number
  chips: ChipBox[]
}): ChipFadeInsets {
  const { scrollLeft, clientWidth, scrollWidth, chips } = input
  const hiddenRight = scrollWidth - clientWidth - scrollLeft
  const viewLeft = scrollLeft
  const viewRight = scrollLeft + clientWidth
  const sorted = chips.filter((chip) => chip.right - chip.left > 0.5).sort((a, b) => a.left - b.left)

  if (sorted.length === 0) {
    return {
      leftInset: scrollLeft > 1 ? CHIP_FADE_FALLBACK_PX : 0,
      rightInset: hiddenRight > 1 ? CHIP_FADE_FALLBACK_PX : 0,
      leftFade: CHIP_FADE_FALLBACK_PX,
      rightFade: CHIP_FADE_FALLBACK_PX,
    }
  }

  const partialRight = sorted.find((chip) => chip.left < viewRight - 0.5 && chip.right > viewRight + 0.5)
  const partialLeft = sorted.find((chip) => chip.left < viewLeft - 0.5 && chip.right > viewLeft + 0.5)

  let rightInset = 0
  let rightFade = 0
  if (hiddenRight > 1) {
    if (partialRight) {
      const previous = [...sorted].reverse().find((chip) => chip.right <= partialRight.left + 0.5)
      // An oversized first chip cannot be covered without hiding the only visible control.
      const fadeStart = previous ? previous.right : viewRight - CHIP_FADE_FALLBACK_PX
      rightFade = Math.max(0, partialRight.left - fadeStart)
      rightInset = Math.max(0, viewRight - fadeStart)
    } else {
      const lastFull = [...sorted].reverse().find((chip) => chip.right <= viewRight + 0.5)
      const gutter = lastFull ? viewRight - lastFull.right : 0
      if (gutter > 1) {
        rightFade = gutter
        rightInset = gutter
      }
    }
    if (rightInset < CHIP_FADE_MIN_PX) {
      const lastFull = [...sorted].reverse().find((chip) => chip.right <= viewRight + 0.5)
      if (lastFull) {
        const half = lastFull.left + (lastFull.right - lastFull.left) / 2
        const fadeStart = Math.max(half, viewRight - CHIP_FADE_MIN_PX)
        rightInset = Math.max(rightInset, viewRight - fadeStart)
        rightFade = rightInset
      }
    }
  }

  let leftInset = 0
  let leftFade = 0
  if (scrollLeft > 1) {
    if (partialLeft) {
      const next = sorted.find((chip) => chip.left >= partialLeft.right - 0.5)
      const fadeEnd = next ? next.left : viewLeft + CHIP_FADE_FALLBACK_PX
      leftFade = Math.max(0, fadeEnd - partialLeft.right)
      leftInset = Math.max(0, fadeEnd - viewLeft)
    } else {
      leftInset = CHIP_FADE_FALLBACK_PX
      leftFade = CHIP_FADE_FALLBACK_PX
    }
  }

  return { leftInset, rightInset, leftFade, rightFade }
}
