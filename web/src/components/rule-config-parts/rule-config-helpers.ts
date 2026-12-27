import type { RuleFile } from '@/types'

/** Issue #137 copy (figma bro). */
export const RULESET_LOCKED_HINT = '规则集已锁定，解锁后可编辑'
export const LOCKED_CONTROL_CLASS = 'cursor-not-allowed opacity-50'
/** Read-only rule inputs: flat --muted fill, default arrow, so they don't read as editable. */
export const LOCKED_INPUT_CLASS = 'h-8 cursor-default bg-muted shadow-none'
/** At 390px a table-fixed row was squeezing each field to ~3 characters. */
export const RULE_FIELD_MIN_CLASS = 'min-w-[calc(140/14*1rem)]'
/**
 * Locked ruleset switch: still shows its real state (no opacity). On = primary
 * desaturated toward the muted grey; off = the grey track. Both keep >= 3:1
 * against the row background (light / dark, selected or not).
 */
export const LOCKED_SWITCH_ON_CLASS = 'size-4 text-[color-mix(in_oklab,var(--primary)_60%,var(--muted-foreground))]'
/** Read-write rows: the open lock shows on hover / focus; on touch screens (no hover) it is always shown. */
export const OPEN_LOCK_VISIBILITY_CLASS = 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100'

export interface RouteRuleHighlightEventDetail {
  pattern?: string
  target?: string
}

export const RULE_ROW_HIGHLIGHT_CLASS = 'bg-primary/10 shadow-[inset_3px_0_0_var(--primary)] transition-[background-color,box-shadow]'

export function sameRowOrder(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index])
}

export function parseExclusionsInput(value: string): string[] {
  return value.split(/\s+/).filter(Boolean)
}

export function getAvailableRuleFileName(files: RuleFile[], baseName: string): string {
  const existingNames = new Set(files.map((file) => file.name))
  if (!existingNames.has(baseName)) return baseName

  let index = 2
  while (existingNames.has(`${baseName}-${index}`)) {
    index += 1
  }
  return `${baseName}-${index}`
}
