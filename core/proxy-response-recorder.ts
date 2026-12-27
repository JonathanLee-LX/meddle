import { safeBodyToDetailAsync } from './body-utils'
import { appendProxyRecord } from './proxy-record'
import type { InspectionStage, ProxyContext, ProxyRecordDetail } from './types'

export interface CompletedProxyResponseInput {
    ctx: ProxyContext
    method: string
    source: string
    target: string
    startTime: number
    protocol?: string
    statusCode: number
    statusMessage?: string
    requestHeaders: ProxyRecordDetail['requestHeaders']
    responseHeaders: ProxyRecordDetail['responseHeaders']
    reqBody: Buffer
    resBody: Buffer
    clientIdentity?: Record<string, unknown>
    inspectionStages?: InspectionStage[]
    pluginResponseInterception: boolean
    emitLegacyResponse: (logData: {
        id: number
        method: string
        source: string
        target: string
        time: string
        protocol?: string
        statusCode: number
        duration: number
        [key: string]: unknown
    }) => void
}

/**
 * Record a completed HTTP/HTTPS proxied response into the in-memory ring buffer
 * and broadcast it to connected WebSocket clients. Shared by both plain HTTP
 * and MITM HTTPS handlers in `index.js`.
 */
export async function recordCompletedProxyResponse(input: CompletedProxyResponseInput): Promise<void> {
    const {
        ctx,
        method,
        source,
        target,
        startTime,
        protocol,
        statusCode,
        statusMessage,
        requestHeaders,
        responseHeaders,
        reqBody,
        resBody,
        clientIdentity,
        inspectionStages = [],
        pluginResponseInterception,
        emitLegacyResponse,
    } = input

    const recordId = ctx.recordIdSeq++
    const logData = {
        id: recordId,
        method,
        source,
        target,
        time: new Date().toLocaleTimeString(),
        ...(protocol ? { protocol } : {}),
        statusCode,
        duration: Date.now() - startTime,
        ...(clientIdentity || {}),
    }

    if (!pluginResponseInterception) emitLegacyResponse(logData)

    const rawEncoding = responseHeaders && responseHeaders['content-encoding']
    const responseEncoding = Array.isArray(rawEncoding) ? rawEncoding[0] : rawEncoding
    const detailBodyLimit = ctx.resolveDetailBodySizeBytes()
    const reqBodyDetail = await safeBodyToDetailAsync(reqBody, detailBodyLimit)
    const resBodyDetail = await safeBodyToDetailAsync(resBody, detailBodyLimit, responseEncoding)

    const detail: ProxyRecordDetail = {
        requestHeaders,
        requestBody: reqBodyDetail.text,
        requestBodyTruncated: reqBodyDetail.truncated,
        requestBodyOriginalBytes: reqBodyDetail.originalBytes,
        responseHeaders,
        responseBody: resBodyDetail.text,
        responseBodyTruncated: resBodyDetail.truncated,
        responseBodyOriginalBytes: resBodyDetail.originalBytes,
        statusCode,
        statusMessage,
        method,
        url: source,
        inspection: inspectionStages.length > 0 ? {
            url: source,
            method,
            stages: inspectionStages,
            totalDuration: inspectionStages.reduce((sum, stage) => sum + stage.duration, 0),
        } : undefined,
    }

    appendProxyRecord(ctx, logData, detail)
}
