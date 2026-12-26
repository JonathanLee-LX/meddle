export interface HeaderEntry {
  key: string
  value: string
}

function headerValueToString(value: unknown): string {
  if (typeof value === 'string') return value
  if (value == null) return ''
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

/** Parse response-header JSON into ordered entries. Invalid text is reported and not applied. */
export function parseHeaderObject(text: string): { entries: HeaderEntry[]; error: string | null } {
  if (!text.trim()) return { entries: [], error: null }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { entries: [], error: '响应头 JSON 无法解析' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { entries: [], error: '响应头必须是 JSON 对象' }
  }
  return {
    entries: Object.entries(parsed).map(([key, value]) => ({
      key,
      value: headerValueToString(value),
    })),
    error: null,
  }
}

/** Skip blank names. Later rows win when names collide, matching JSON objects. */
export function serializeHeaderEntries(entries: HeaderEntry[]): string {
  const headers: Record<string, string> = {}
  for (const entry of entries) {
    const key = entry.key.trim()
    if (!key) continue
    headers[key] = entry.value
  }
  return JSON.stringify(headers, null, 2)
}
