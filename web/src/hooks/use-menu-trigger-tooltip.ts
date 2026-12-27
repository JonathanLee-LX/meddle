import { useRef, useState } from 'react'

/**
 * Tooltip state for an icon button that opens a menu.
 * The tip stays closed while the menu is open, and the focus Radix restores
 * to the trigger on close does not reopen it (that tip would sit above a
 * confirm dialog). A later hover or a fresh focus still opens it.
 */
export function useMenuTriggerTooltip() {
  const menuOpenRef = useRef(false)
  const suppressTipRef = useRef(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [tipOpen, setTipOpen] = useState(false)

  const onMenuOpenChange = (next: boolean) => {
    menuOpenRef.current = next
    setMenuOpen(next)
    if (!next) {
      suppressTipRef.current = true
      setTipOpen(false)
    }
  }

  const onTooltipOpenChange = (next: boolean) => {
    if (menuOpenRef.current || (next && suppressTipRef.current)) {
      if (next) suppressTipRef.current = false
      setTipOpen(false)
      return
    }
    setTipOpen(next)
  }

  return {
    menuOpen,
    tooltipOpen: menuOpen ? false : tipOpen,
    onMenuOpenChange,
    onTooltipOpenChange,
  }
}
