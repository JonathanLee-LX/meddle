import type { AgentTool } from '../types'
import { normalizeMockRuleId } from './mock-tools'
import { asOptionalNumber } from './shared'

function normalizeLogListInput(input: Record<string, unknown>) {
    const limit = asOptionalNumber(input.limit, 'limit') ?? 20
    const method = typeof input.method === 'string' && input.method.trim() ? input.method.trim().toUpperCase() : null
    const keyword = typeof input.keyword === 'string' && input.keyword.trim() ? input.keyword.trim() : null
    const statusCode = asOptionalNumber(input.statusCode, 'statusCode')
    return {
        limit: Math.min(100, Math.max(1, Math.floor(limit))),
        method,
        keyword,
        statusCode,
    }
}

function createLogListTool(): AgentTool {
    return {
        name: 'log_list',
        description: '查看最近的代理请求日志，可按 method、statusCode 或关键词过滤。',
        risk: 'read',
        requiresConfirmation: false,
        parameters: {
            type: 'object',
            properties: {
                limit: { type: 'number', description: '返回数量，默认 20，最大 100。' },
                method: { type: 'string', description: '可选 HTTP 方法过滤。' },
                statusCode: { type: 'number', description: '可选状态码过滤。' },
                keyword: { type: 'string', description: '可选关键词，匹配源地址或目标地址。' },
            },
            additionalProperties: false,
        },
        execute(input, ctx) {
            const normalized = normalizeLogListInput(input)
            const records = [...ctx.serverContext.proxyRecordArr].reverse()
                .filter((record) => !normalized.method || record.method.toUpperCase() === normalized.method)
                .filter((record) => normalized.statusCode === undefined || record.statusCode === normalized.statusCode)
                .filter((record) => {
                    if (!normalized.keyword) return true
                    return record.source.includes(normalized.keyword) || record.target.includes(normalized.keyword)
                })
                .slice(0, normalized.limit)
            return {
                total: ctx.serverContext.proxyRecordArr.length,
                returned: records.length,
                records,
            }
        },
    }
}

function createLogDetailTool(): AgentTool {
    return {
        name: 'log_detail_get',
        description: '按日志 ID 查看请求详情，包括请求头、响应头、body 摘要和状态码。',
        risk: 'read',
        requiresConfirmation: false,
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'number', description: '日志记录 ID。' },
            },
            required: ['id'],
            additionalProperties: false,
        },
        execute(input, ctx) {
            const id = normalizeMockRuleId(input)
            const detail = ctx.serverContext.proxyRecordDetailMap.get(id)
            const record = ctx.serverContext.proxyRecordArr.find((item) => item.id === id)
            if (!detail && !record) {
                throw new Error(`未找到日志记录: ${id}`)
            }
            return {
                record,
                detail: detail || null,
            }
        },
    }
}

export function createLogTools(): AgentTool[] {
    return [
        createLogListTool(),
        createLogDetailTool(),
    ]
}
