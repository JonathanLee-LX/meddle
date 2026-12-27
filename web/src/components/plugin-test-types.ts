export type HeaderDiffStatus = 'unchanged' | 'changed' | 'added' | 'removed'

export interface HeaderDiffRow {
  key: string
  displayKey: string
  originalValue: string
  modifiedValue: string
  status: HeaderDiffStatus
}

export interface PluginTestDialogProps {
  open?: boolean
  onOpenChange?: (open: boolean) => void
  embedded?: boolean
  /** Render a plain heading. Required outside a Dialog, such as the plugins page. */
  plainHeading?: boolean
  pluginId: string
  pluginName: string
  hooks: string[]
  /** Custom plugin file name; defaults to the `local.<name>.js` convention */
  filename?: string
  onPluginFixed?: () => void
}

export interface TestErrorItem {
  hookName: string
  message: string
  stack?: string
}

export interface PluginHookResult {
  status?: 'success' | 'error' | string
  error?: string
  stack?: string
  duration?: number
  targetChanged?: string
}

export interface PluginTestRequestSnapshot {
  headers?: Record<string, unknown>
  body?: string
}

export interface PluginTestResponseSnapshot {
  statusCode?: number
  bodyLength: number
  bodyPreview?: string
  bodyForDiff?: string
  bodyChanged?: boolean
  headers?: Record<string, unknown>
}

export interface PluginTestRealRequest {
  fetchDuration?: number
  fetchError?: string
  method: string
  targetResolved?: boolean
  testMode?: 'integrated' | 'standalone' | string
  url: string
  usedMock?: boolean
}

export interface PluginTestLog {
  level: string
  message: string
}

export interface PluginTestResults {
  error?: string
  hookResults?: Record<string, PluginHookResult>
  logs?: PluginTestLog[]
  modifiedRequest?: PluginTestRequestSnapshot
  modifiedResponse?: PluginTestResponseSnapshot
  originalRequest?: PluginTestRequestSnapshot
  originalResponse?: PluginTestResponseSnapshot
  realRequest?: PluginTestRealRequest
  requestBodyChanged?: boolean
  requestHeadersChanged?: boolean
  responseHeadersChanged?: boolean
  shortCircuited?: boolean
  shortCircuitResponse?: {
    body?: string
    statusCode?: number
  }
}

export function normalizeHeaders(headers: Record<string, unknown> | undefined): Map<string, { displayKey: string; value: string }> {
  const map = new Map<string, { displayKey: string; value: string }>()
  if (!headers || typeof headers !== 'object') return map

  Object.entries(headers).forEach(([key, value]) => {
    map.set(key.toLowerCase(), {
      displayKey: key,
      value: value != null ? String(value) : '',
    })
  })

  return map
}

export function buildHeaderDiffRows(
  originalHeaders: Record<string, unknown> | undefined,
  modifiedHeaders: Record<string, unknown> | undefined,
): HeaderDiffRow[] {
  const originalMap = normalizeHeaders(originalHeaders)
  const modifiedMap = normalizeHeaders(modifiedHeaders)
  const keys = Array.from(new Set([...originalMap.keys(), ...modifiedMap.keys()])).sort()

  return keys.map((key) => {
    const originalEntry = originalMap.get(key)
    const modifiedEntry = modifiedMap.get(key)
    const originalValue = originalEntry?.value ?? ''
    const modifiedValue = modifiedEntry?.value ?? ''

    let status: HeaderDiffStatus = 'unchanged'
    if (!originalEntry && modifiedEntry) status = 'added'
    else if (originalEntry && !modifiedEntry) status = 'removed'
    else if (originalValue !== modifiedValue) status = 'changed'

    return {
      key,
      displayKey: modifiedEntry?.displayKey ?? originalEntry?.displayKey ?? key,
      originalValue,
      modifiedValue,
      status,
    }
  })
}

export function getHeaderCellClassName(status: HeaderDiffStatus, column: 'original' | 'modified'): string {
  const base = 'rounded-md border px-2 py-1.5'
  if (status === 'unchanged') return `${base} border-transparent`
  if (status === 'changed') return `${base} border-orange-300 bg-orange-500/10`
  if (status === 'added') return column === 'modified'
    ? `${base} border-green-300 bg-green-500/10`
    : `${base} border-transparent opacity-50`
  if (status === 'removed') return column === 'original'
    ? `${base} border-red-300 bg-red-500/10`
    : `${base} border-transparent opacity-50`
  return base
}

export function getFixStageLabel(stage: 'idle' | 'generating' | 'saving' | 'reloading' | 'retesting'): string {
  switch (stage) {
    case 'generating':
      return 'AI 正在流式生成修复代码'
    case 'saving':
      return '正在保存修复后的插件代码'
    case 'reloading':
      return '正在热加载插件'
    case 'retesting':
      return '正在重新执行插件测试'
    default:
      return ''
  }
}
