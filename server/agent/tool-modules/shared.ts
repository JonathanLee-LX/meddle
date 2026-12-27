import type { AgentTool } from '../types'

export type ToolRegistry = Map<string, AgentTool>

export function asString(value: unknown, field: string): string {
    if (typeof value !== 'string' || !value.trim()) {
        throw new Error(`缺少 ${field}`)
    }
    return value.trim()
}

export function asStringArray(value: unknown): string[] {
    if (value === undefined) return []
    if (!Array.isArray(value)) throw new Error('exclusions 必须是字符串数组')
    return value.map((item) => asString(item, 'exclusion'))
}

export function asOptionalNumber(value: unknown, field: string): number | undefined {
    if (value === undefined) return undefined
    const parsed = typeof value === 'number' ? value : Number(value)
    if (!Number.isFinite(parsed)) {
        throw new Error(`${field} 必须是数字`)
    }
    return parsed
}

export function asOptionalBoolean(value: unknown): boolean | undefined {
    if (value === undefined) return undefined
    if (typeof value === 'boolean') return value
    if (value === 'true') return true
    if (value === 'false') return false
    throw new Error('enabled 必须是布尔值')
}

export function asHeaders(value: unknown): Record<string, string> | undefined {
    if (value === undefined) return undefined
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('headers 必须是对象')
    }
    const headers: Record<string, string> = {}
    for (const [key, headerValue] of Object.entries(value as Record<string, unknown>)) {
        if (typeof headerValue !== 'string') {
            throw new Error(`header ${key} 必须是字符串`)
        }
        headers[key] = headerValue
    }
    return headers
}
