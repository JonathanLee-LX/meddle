import * as fs from 'fs'
import { resolveTargetUrl } from '../helpers'
import { makeProxyRequest } from './h2-pool'
import { getMimeType } from './map-local'
import { appendProxyRecord } from './proxy-record'
import { safeBodyToDetailAsync } from './body-utils'
import type { MockHandler, ProxyContext, ProxyRecord, ProxyRecordDetail } from './types'

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
    'connection',
    'keep-alive',
    'proxy-connection',
    'proxy-authorization',
    'transfer-encoding',
    'content-length',
    'upgrade',
])

export interface ReplayRequestInput {
    ctx: ProxyContext
    recordId: number
    mockHandler: Pick<MockHandler, 'matchMockRule' | 'buildMockResponseForTest'>
}

export interface ReplayRequestResult {
    recordId: number
    logData: ProxyRecord
}

function httpError(status: number, message: string): Error & { status: number } {
    return Object.assign(new Error(message), { status })
}

function sanitizeReplayHeaders(
    rawHeaders: Record<string, string | string[] | undefined> | undefined,
    host: string,
): Record<string, string | string[]> {
    const headers: Record<string, string | string[]> = {}
    for (const [key, value] of Object.entries(rawHeaders || {})) {
        if (value === undefined) continue
        const lk = key.toLowerCase()
        if (lk.startsWith(':') || HOP_BY_HOP_REQUEST_HEADERS.has(lk)) continue
        headers[lk] = value
    }
    headers.host = host
    return headers
}

function fileUrlToPath(fileUrl: string): string {
    let filePath = fileUrl.replace(/^file:\/\//, '')
    if (/^\/[A-Za-z]:\//.test(filePath)) filePath = filePath.substring(1)
    return decodeURIComponent(filePath)
}

async function readStreamChunks(stream: NodeJS.ReadableStream): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = []
        stream.on('data', (chunk: Buffer | string) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        })
        stream.on('end', () => resolve(Buffer.concat(chunks)))
        stream.on('error', reject)
        stream.on('aborted', () => reject(new Error('upstream stream aborted')))
    })
}

export async function replayRecordedRequest(input: ReplayRequestInput): Promise<ReplayRequestResult> {
    const { ctx, recordId, mockHandler } = input
    const detail = ctx.proxyRecordDetailMap.get(recordId)
    const record = ctx.proxyRecordArr.find((item) => item.id === recordId)
    if (!detail && !record) {
        throw httpError(404, '请求记录不存在或详情已过期')
    }

    const method = (detail?.method || record?.method || 'GET').toUpperCase()
    const source = detail?.url || record?.source || ''
    let sourceUrl: URL
    try {
        sourceUrl = new URL(source)
    } catch {
        throw httpError(400, `无效的请求 URL: ${source}`)
    }
    if (sourceUrl.protocol !== 'http:' && sourceUrl.protocol !== 'https:') {
        throw httpError(400, `仅支持重放 HTTP/HTTPS 请求: ${sourceUrl.protocol}`)
    }

    const requestHeaders = sanitizeReplayHeaders(detail?.requestHeaders, sourceUrl.host)
    const rawBody = detail?.requestBody || ''
    const reqBody = (method === 'GET' || method === 'HEAD') && rawBody === ''
        ? Buffer.alloc(0)
        : Buffer.from(rawBody, 'utf8')
    const startTime = Date.now()
    const detailBodyLimit = ctx.resolveDetailBodySizeBytes()

    // 1. Mock path
    const mockRule = mockHandler.matchMockRule(source, method)
    if (mockRule) {
        const mockRes = mockHandler.buildMockResponseForTest(mockRule, requestHeaders)
        const resBodyBuf = Buffer.from(mockRes.body || '', 'utf8')
        const reqDetail = await safeBodyToDetailAsync(reqBody, detailBodyLimit)
        const resDetail = await safeBodyToDetailAsync(resBodyBuf, detailBodyLimit)
        const newId = ctx.recordIdSeq++
        const logData = {
            id: newId,
            method,
            source,
            target: `[MOCK: ${mockRule.name || mockRule.urlPattern}]`,
            time: new Date().toLocaleTimeString(),
            mock: true as const,
            statusCode: mockRes.statusCode,
            duration: Date.now() - startTime,
            clientType: 'local' as const,
            mockRuleId: mockRule.id,
            mockRuleName: mockRule.name,
        }
        const newDetail: ProxyRecordDetail = {
            requestHeaders: requestHeaders as Record<string, any>,
            requestBody: reqDetail.text,
            requestBodyTruncated: reqDetail.truncated,
            requestBodyOriginalBytes: reqDetail.originalBytes,
            responseHeaders: mockRes.headers,
            responseBody: resDetail.text,
            responseBodyTruncated: resDetail.truncated,
            responseBodyOriginalBytes: resDetail.originalBytes,
            statusCode: mockRes.statusCode,
            statusMessage: 'OK (Mock)',
            method,
            url: source,
        }
        appendProxyRecord(ctx, logData, newDetail)
        return { recordId: newId, logData }
    }

    // 2. Map-local path
    const resolvedTarget = resolveTargetUrl(source, ctx.routeRules)
    if (resolvedTarget && resolvedTarget.startsWith('file://')) {
        const filePath = fileUrlToPath(resolvedTarget)
        let statusCode = 200
        let statusMessage = 'OK'
        let responseHeaders: Record<string, any> = {
            'Content-Type': 'text/plain; charset=utf-8',
            'Access-Control-Allow-Origin': '*',
        }
        let resBodyBuf: Buffer

        if (!fs.existsSync(filePath)) {
            statusCode = 404
            statusMessage = 'Not Found'
            resBodyBuf = Buffer.from(`File not found: ${filePath}`, 'utf8')
        } else if (fs.statSync(filePath).isDirectory()) {
            statusCode = 403
            statusMessage = 'Forbidden'
            resBodyBuf = Buffer.from(`Is a directory: ${filePath}`, 'utf8')
        } else {
            const mimeType = getMimeType(filePath)
            resBodyBuf = fs.readFileSync(filePath)
            responseHeaders = {
                'Content-Type': mimeType,
                'Content-Length': String(resBodyBuf.length),
                'Access-Control-Allow-Origin': '*',
            }
        }

        const reqDetail = await safeBodyToDetailAsync(reqBody, detailBodyLimit)
        const resDetail = await safeBodyToDetailAsync(resBodyBuf, detailBodyLimit)
        const newId = ctx.recordIdSeq++
        const logData: ProxyRecord = {
            id: newId,
            method,
            source,
            target: resolvedTarget,
            time: new Date().toLocaleTimeString(),
            mapLocal: true,
            statusCode,
            duration: Date.now() - startTime,
            clientType: 'local',
        }
        const newDetail: ProxyRecordDetail = {
            requestHeaders: requestHeaders as Record<string, any>,
            requestBody: reqDetail.text,
            requestBodyTruncated: reqDetail.truncated,
            requestBodyOriginalBytes: reqDetail.originalBytes,
            responseHeaders,
            responseBody: resDetail.text,
            responseBodyTruncated: resDetail.truncated,
            responseBodyOriginalBytes: resDetail.originalBytes,
            statusCode,
            statusMessage,
            method,
            url: source,
        }
        appendProxyRecord(ctx, logData, newDetail)
        return { recordId: newId, logData }
    }

    // 3. Upstream HTTP/HTTPS path
    const target = resolvedTarget || source
    try {
        const proxyRes = await makeProxyRequest(target, method, requestHeaders, reqBody)
        const resBodyBuf = await readStreamChunks(proxyRes.stream)
        const contentEncoding = proxyRes.headers?.['content-encoding'] as string | undefined
        const reqDetail = await safeBodyToDetailAsync(reqBody, detailBodyLimit)
        const resDetail = await safeBodyToDetailAsync(resBodyBuf, detailBodyLimit, contentEncoding)

        const newId = ctx.recordIdSeq++
        const logData: ProxyRecord = {
            id: newId,
            method,
            source,
            target,
            time: new Date().toLocaleTimeString(),
            protocol: proxyRes.protocol,
            statusCode: proxyRes.statusCode,
            duration: Date.now() - startTime,
            clientType: 'local',
        }
        const newDetail: ProxyRecordDetail = {
            requestHeaders: requestHeaders as Record<string, any>,
            requestBody: reqDetail.text,
            requestBodyTruncated: reqDetail.truncated,
            requestBodyOriginalBytes: reqDetail.originalBytes,
            responseHeaders: proxyRes.headers,
            responseBody: resDetail.text,
            responseBodyTruncated: resDetail.truncated,
            responseBodyOriginalBytes: resDetail.originalBytes,
            statusCode: proxyRes.statusCode,
            statusMessage: proxyRes.statusMessage,
            method,
            url: source,
        }
        appendProxyRecord(ctx, logData, newDetail)
        return { recordId: newId, logData }
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        throw httpError(502, `重放请求失败: ${message}`)
    }
}
