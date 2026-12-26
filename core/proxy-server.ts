import * as http from 'http'
import * as http2 from 'http2'
import * as fs from 'fs'
import * as path from 'path'
import { connect, type Socket } from 'net'
import type { TLSSocket } from 'tls'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import chalk from 'chalk'
import _debug from 'debug'
import { resolveTargetUrl, getFreePort, listenWithRetry } from '../helpers'
import { ensureRootCA, getRootCAPath } from '../cert'
import { decideRoute } from './route-decision'
import { sendShortResponse } from './short-response'
import { recordCompletedProxyResponse } from './proxy-response-recorder'
import { establishConnectTunnel, isExpectedSocketError } from './connect-tunnel'
import { wireMitmClientSocket } from './mitm-socket'
import {
    createClientIdentityResolver,
    createMitmClientIdentityRegistry,
    enrichClientIdentityWithApplication,
    getRequestClientIdentity,
    pluginClientIdentity,
} from './client-identity'
import { createApplicationIdentityResolver } from './application-identity'
import {
    authorizeProxyClient,
    authorizeManagementRequest,
    buildRemoteAccessConfig,
    buildRemoteSetupHtml,
    createRemoteAccessInfo,
    getLanIPv4Addresses,
    isLoopbackAddress,
    isProxyHost,
    parseConnectAuthority,
    resolveSetupAddress,
    stripProxyHeaders,
} from './remote-access'
import { isAllowedControlPlaneRequest } from './control-plane-security'
import { replayRecordedRequest } from './request-replay'
import { createProxyContext } from './proxy-context'
import { cleanHeadersForH2, makeProxyRequest, shouldRejectUnauthorizedUpstream } from './h2-pool'
import {
    createMockHandler,
    detectLegacyMocksPath,
    readConfiguredMocksPath,
    formatLegacyMocksNotice,
} from './mock-handler'
import { handleMapLocalRequest } from './map-local'
import { createRouteLoader } from './route-loader'
import { createPluginIntercept } from './plugin-intercept'
import { isStreamingResponse } from './streaming-response'
import { createPluginBootstrapRunner } from './plugin-bootstrap-runner'
import { openBrowserWithProxy } from './browser'
import { handleLocalRequest } from './static-server'
import { createConfigDiagnostics } from './config-diagnostics'
import { appendProxyRecord, appendUpstreamErrorRecord } from './proxy-record'
import { createRuntimeHealthMonitor, parseWatchdogConfig } from './runtime-health'
import { createRateLimitedLogger } from './log-rate-limit'
import { createApp, type ServerContext } from '../server/index'
import { resolveMeddleHome } from './meddle-home'

interface PackageJsonMeta {
    name: string
    version: string
}

interface UpdateCheckModule {
    runAsyncUpdateCheck: (opts: { current: string }) => void
}

interface CrashReportModule {
    recordCrash: (opts: {
        home: string
        error: Error
        version: string
        envKeys: string[]
        context: Record<string, unknown>
    }) => string | null
    crashFingerprint: (err: Error) => string
}

interface MitmServerMeta {
    lastUsedAt: number
    activeSockets: Set<TLSSocket>
    wsServer?: WebSocketServer
    registerClientIdentity?: (remotePort: number | undefined, identity: Record<string, unknown>) => void
}

interface NodeEasyCertModule {
    crtMgr: {
        getCertificate: (
            host: string,
            cb: (error: Error | null, key: string, crt: string) => void,
        ) => void
    }
}

interface UpstreamErrorInfo {
    method: string
    source: string
    target: string
    startTime?: number
    clientIdentity?: Record<string, unknown>
    requestHeaders?: Record<string, string | string[] | undefined>
    reqBody?: Buffer | string
    err: unknown
    statusCode?: number
}

interface ResponseLike {
    destroyed?: boolean
    writableEnded?: boolean
    headersSent?: boolean
    writeHead: (statusCode: number, headers?: Record<string, any>) => unknown
    end: (chunk?: any) => unknown
    destroy?: () => unknown
}

const UPSTREAM_TIMEOUT_CODE = 'UPSTREAM_TIMEOUT'
const MITM_SERVER_IDLE_TTL_MS = 10 * 60 * 1000
const MITM_SERVER_SWEEP_INTERVAL_MS = 60 * 1000
const MAX_WS_BUFFERED_MESSAGES = 1000
const MAX_FATAL_LOG_CHARS = 20000

function loadPackageMeta(): PackageJsonMeta {
    // Compiled to dist/core/proxy-server.js -> repo root package.json
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require(path.resolve(__dirname, '../../package.json')) as PackageJsonMeta
}

function loadUpdateCheck(): UpdateCheckModule {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('../../bin/lib/update-check') as UpdateCheckModule
}

function loadCrashReport(): CrashReportModule {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('../../bin/lib/crash-report') as CrashReportModule
}

function getErrorMessage(err: unknown): string {
    if (err && typeof err === 'object' && 'message' in err && (err as { message?: unknown }).message) {
        return String((err as { message: unknown }).message)
    }
    return String(err)
}

function getErrorKey(err: unknown): string {
    if (err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code) {
        return String((err as { code: unknown }).code)
    }
    return getErrorMessage(err)
}

function finishResponseWithProxyError(res: ResponseLike, statusCode = 502): void {
    try {
        if (res.destroyed || res.writableEnded) return
        if (!res.headersSent) {
            res.writeHead(statusCode)
            res.end()
            return
        }
        if (typeof res.destroy === 'function') {
            res.destroy()
        } else {
            res.end()
        }
    } catch {
        // Ignore socket tear-down races.
    }
}

function previewRequestBody(reqBody: Buffer | string | undefined): string {
    if (!reqBody) return ''
    try {
        if (Buffer.isBuffer(reqBody)) {
            const slice = reqBody.length > 65536 ? reqBody.subarray(0, 65536) : reqBody
            return slice.toString('utf8')
        }
        return String(reqBody)
    } catch {
        return ''
    }
}

function formatFatalError(reason: unknown): string {
    if (reason && typeof reason === 'object' && 'stack' in reason && (reason as { stack?: unknown }).stack) {
        return String((reason as { stack: unknown }).stack)
    }
    if (reason instanceof Error) return `${reason.name}: ${reason.message}`
    if (typeof reason === 'string') return reason

    try {
        return JSON.stringify(reason)
    } catch {
        return String(reason)
    }
}

function writeFatalError(type: string, reason: unknown): void {
    let message = `[fatal] ${type}\n${formatFatalError(reason)}\n`
    if (message.length > MAX_FATAL_LOG_CHARS) {
        message = message.slice(0, MAX_FATAL_LOG_CHARS) + '\n[fatal] stack truncated\n'
    }

    try {
        fs.writeSync(2, message)
    } catch {
        // If stderr itself fails, exit anyway; the process is in an undefined state.
    }
}

export function startProxyServer(): void {
    const proxyDebug = _debug('proxy')
    const packageMeta = loadPackageMeta()
    const { runAsyncUpdateCheck } = loadUpdateCheck()
    const { recordCrash, crashFingerprint } = loadCrashReport()
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { crtMgr } = require('../cert') as NodeEasyCertModule

    const upstreamRequestTimeoutMs = process.env.MEDDLE_UPSTREAM_TIMEOUT_MS
        ? parseInt(process.env.MEDDLE_UPSTREAM_TIMEOUT_MS, 10)
        : 60000

    const ctx = createProxyContext()
    const mitmMeta = new WeakMap<http2.Http2SecureServer, MitmServerMeta>()
    const handledUpgradeSockets = new WeakSet<object>()
    const activeProxySockets = new Set<Socket>()

    function getMitmMeta(server: http2.Http2SecureServer): MitmServerMeta {
        let meta = mitmMeta.get(server)
        if (!meta) {
            meta = {
                lastUsedAt: Date.now(),
                activeSockets: new Set<TLSSocket>(),
            }
            mitmMeta.set(server, meta)
        }
        return meta
    }

    function markMitmServerUsed(server: http2.Http2SecureServer): void {
        getMitmMeta(server).lastUsedAt = Date.now()
    }

    function closeIdleMitmServer(originHost: string, server: http2.Http2SecureServer): void {
        if (ctx.httpsServerMap.get(originHost) !== server) return

        ctx.httpsServerMap.delete(originHost)
        const meta = getMitmMeta(server)
        try { meta.wsServer?.close() } catch { /* ignore */ }
        try {
            server.close((err) => {
                if (err) proxyDebug('MITM server close error', originHost, err.message)
            })
        } catch (err) {
            proxyDebug('MITM server close failed', originHost, getErrorMessage(err))
        }
    }

    function sweepIdleMitmServers(): void {
        const now = Date.now()
        for (const [originHost, server] of ctx.httpsServerMap.entries() as IterableIterator<[string, http2.Http2SecureServer]>) {
            const meta = getMitmMeta(server)
            if (meta.activeSockets.size === 0 && now - meta.lastUsedAt >= MITM_SERVER_IDLE_TTL_MS) {
                closeIdleMitmServer(originHost, server)
            }
        }
    }

    const mitmServerSweepTimer = setInterval(sweepIdleMitmServers, MITM_SERVER_SWEEP_INTERVAL_MS)
    mitmServerSweepTimer.unref?.()

    const remoteAccess = buildRemoteAccessConfig()
    const lanAddresses = getLanIPv4Addresses()
    const clientIdentityResolver = createClientIdentityResolver(ctx.settingsPath)
    const applicationIdentityResolver = createApplicationIdentityResolver()
    const rateLimitedLogger = createRateLimitedLogger(console, {
        windowMs: Number(process.env.MEDDLE_LOG_RATE_LIMIT_WINDOW_MS) || 60000,
        maxPerWindow: Number(process.env.MEDDLE_LOG_RATE_LIMIT_MAX) || 20,
    })

    const mockHandler = createMockHandler(ctx)
    const pluginIntercept = createPluginIntercept(ctx)
    const pluginBoot = createPluginBootstrapRunner(ctx, mockHandler)

    const runtimeHealth = createRuntimeHealthMonitor({
        getSnapshotInput: () => {
            const mitmServers = Array.from(ctx.httpsServerMap.entries() as IterableIterator<[string, http2.Http2SecureServer]>).map(([host, server]) => {
                const address = server.address && server.address()
                const port = address && typeof address === 'object' ? address.port : null
                const meta = getMitmMeta(server)
                const activeSockets = meta.activeSockets.size
                const webSockets = meta.wsServer?.clients?.size || 0
                const lastUsedAt = meta.lastUsedAt || null

                return {
                    host,
                    port,
                    activeSockets,
                    webSockets,
                    lastUsedAt,
                    idleForMs: lastUsedAt ? Date.now() - lastUsedAt : null,
                }
            })
            const mitmTlsSockets = mitmServers.reduce((sum, item) => sum + item.activeSockets, 0)
            const webSockets = (ctx.localWSServer?.clients?.size || 0)
                + mitmServers.reduce((sum, item) => sum + item.webSockets, 0)
            const connections = {
                proxySockets: activeProxySockets.size,
                mitmTlsSockets,
                webSockets,
                total: activeProxySockets.size + mitmTlsSockets + webSockets,
            }

            return {
                connections,
                mitmServers,
                logRateLimit: rateLimitedLogger.getStats(),
            }
        },
        config: parseWatchdogConfig(process.env),
    })

    function logRuntimeError(key: string, ...args: unknown[]): void {
        rateLimitedLogger.error(key, ...args)
    }

    function failProxyWithUpstreamError(res: ResponseLike, info: UpstreamErrorInfo): void {
        finishResponseWithProxyError(res, info.statusCode || 502)
        try {
            appendUpstreamErrorRecord(ctx, {
                method: info.method,
                source: info.source,
                target: info.target,
                startTime: info.startTime || Date.now(),
                clientIdentity: info.clientIdentity,
                requestHeaders: info.requestHeaders,
                requestBody: previewRequestBody(info.reqBody),
                err: info.err,
                statusCode: info.statusCode || 502,
            })
        } catch {
            // Never let logging failures break error responses.
        }
    }

    let fatalErrorInProgress = false

    function handleFatalError(type: string, reason: unknown): void {
        if (!fatalErrorInProgress) {
            fatalErrorInProgress = true
            writeFatalError(type, reason)

            const err = reason instanceof Error ? reason : new Error(String(reason))
            try {
                const home = resolveMeddleHome()
                const crashFile = recordCrash({
                    home,
                    error: err,
                    version: packageMeta.version,
                    envKeys: Object.keys(process.env || {}),
                    context: {
                        fatalType: type,
                        connections: activeProxySockets.size,
                        mitmServers: ctx.httpsServerMap ? ctx.httpsServerMap.size : 0,
                    },
                })
                if (crashFile) {
                    console.error(`[fatal] 崩溃报告已保存: ${crashFile} (指纹 ${crashFingerprint(err)})`)
                }
            } catch {
                // Crash report failures must not prevent exit.
            }
        }

        process.exit(1)
    }

    function startRuntimeWatchdog(): void {
        if (!runtimeHealth.config.enabled) return

        const timer = setInterval(() => {
            const evaluation = runtimeHealth.evaluate()
            if (!evaluation.shouldWarn) return

            const message = `watchdog ${evaluation.status}: ${evaluation.reasons.join('; ')} (${evaluation.consecutiveFailures}/${runtimeHealth.config.failureThreshold})`
            rateLimitedLogger.warn('watchdog:runtime-health', message)
            if (evaluation.shouldExit) {
                handleFatalError('watchdog', new Error(message))
            }
        }, runtimeHealth.config.intervalMs)
        timer.unref?.()
    }

    let configDiag: ReturnType<typeof createConfigDiagnostics> | null = null
    let proxyServer!: http.Server

    const serverContext: ServerContext = {
        get currentMocksPath() { return ctx.currentMocksPath },
        set currentMocksPath(p) { ctx.currentMocksPath = p },
        routeRules: ctx.routeRules,
        ruleMap: ctx.ruleMap,
        excludeMap: ctx.excludeMap,
        proxyRecordArr: ctx.proxyRecordArr,
        proxyRecordDetailMap: ctx.proxyRecordDetailMap as ServerContext['proxyRecordDetailMap'],
        recordIdSeq: ctx.recordIdSeq,
        get mockRules() { return ctx.mockRules },
        set mockRules(rules) { ctx.mockRules = rules },
        get mockIdSeq() { return ctx.mockIdSeq },
        set mockIdSeq(seq) { ctx.mockIdSeq = seq },
        requestPipeline: ctx.requestPipeline as unknown as ServerContext['requestPipeline'],
        builtinLoggerPlugin: ctx.builtinLoggerPlugin as unknown as ServerContext['builtinLoggerPlugin'],
        shadowCompareTracker: ctx.shadowCompareTracker,
        onModeGate: ctx.onModeGate as unknown as ServerContext['onModeGate'],
        pluginManager: ctx.pluginManager,
        hookDispatcher: ctx.hookDispatcher,
        settingsPath: ctx.settingsPath,
        meddleDir: ctx.meddleDir,
        appInfo: { name: packageMeta.name, version: packageMeta.version },
        settings: null,
        loadMockRules: () => {
            mockHandler.loadMockRules()
            serverContext.mockRules = ctx.mockRules
            serverContext.mockIdSeq = ctx.mockIdSeq
        },
        saveMockRules: () => mockHandler.saveMockRules(),
        assertMocksWritable: () => mockHandler.assertMocksWritable(),
        getMocksParseError: () => mockHandler.getMocksParseError(),
        reloadCustomPlugins: () => pluginBoot.reloadCustomPlugins(),
        unloadCustomPlugin: (pluginId) => pluginBoot.unloadCustomPlugin(pluginId),
        logRuleMap: () => routeLoader.logRuleMap(),
        reloadAllRuleFiles: () => routeLoader.reloadAllRuleFiles(),
        broadcastToAllClients: (data) => {
            if (ctx.localWSServer) {
                ctx.localWSServer.clients.forEach((client: WebSocket) => {
                    if (client.readyState === 1) client.send(JSON.stringify(data))
                })
            }
        },
        appendProxyRecordFromPluginTest: (logData, detail) => {
            const recordId = ctx.recordIdSeq++
            const entry = { id: recordId, ...pluginClientIdentity(), ...logData }
            appendProxyRecord(ctx, entry, detail)
        },
        getMockFilePath: () => mockHandler.getMockFilePath(),
        performConfigDiagnostics: () => configDiag
            ? configDiag.performConfigDiagnostics()
            : { status: 'ok', checks: [], errors: [], warnings: [] },
        loadSettingsSync: () => configDiag ? configDiag.loadSettingsSync() : {},
        refreshClientAliases: () => clientIdentityResolver.refresh(),
        resolveTargetUrlForTest: (url) => resolveTargetUrl(url, ctx.routeRules) || url,
        canUsePipelineExecuteForTest: (source) => pluginIntercept.canUsePipelineExecuteForSource(source),
        matchMockRuleForTest: (url, method) => mockHandler.matchMockRule(url, method),
        shouldUseMockForTest: (source, rule) => !pluginIntercept.shouldUsePluginMockForRequest(source, rule),
        buildMockResponseForTest: (rule) => mockHandler.buildMockResponseForTest(rule as Parameters<typeof mockHandler.buildMockResponseForTest>[0]),
        getRemoteAccessInfo: () => {
            const address = proxyServer.address()
            const port = address && typeof address === 'object' ? address.port : null
            return createRemoteAccessInfo(remoteAccess, lanAddresses, port)
        },
        getRuntimeHealth: () => runtimeHealth.snapshot() as unknown as ReturnType<ServerContext['getRuntimeHealth']>,
        replayRequest: (id) => replayRecordedRequest({ ctx, recordId: id, mockHandler }),
    }

    configDiag = createConfigDiagnostics(ctx, serverContext, mockHandler)
    const routeLoader = createRouteLoader(ctx, serverContext)
    const expressApp = createApp(serverContext)

    serverContext.loadMockRules()
    const legacy = detectLegacyMocksPath(readConfiguredMocksPath(ctx.settingsPath), ctx.meddleDir)
    if (legacy) console.warn(formatLegacyMocksNotice(legacy))

    routeLoader.initRouteRules()
    mockHandler.initMockFileWatcher(() => {
        serverContext.mockRules = ctx.mockRules
        serverContext.mockIdSeq = ctx.mockIdSeq
        serverContext.broadcastToAllClients({ type: 'mocksUpdated', rules: ctx.mockRules })
    })

    proxyServer = http.createServer(async (req, res) => {
        const address = proxyServer.address()
        const serverPort = address && typeof address === 'object' ? address.port : 0
        const requestUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
        const requestTargetsProxy = isProxyHost(req.headers.host, serverPort, lanAddresses)

        if (requestTargetsProxy) {
            if (requestUrl.pathname === '/_meddle/ca.crt') {
                const rootCAPath = getRootCAPath()
                res.writeHead(200, {
                    'Content-Type': 'application/x-x509-ca-cert',
                    'Content-Disposition': 'attachment; filename="meddle-ca.crt"',
                    'Cache-Control': 'no-store',
                })
                const certStream = fs.createReadStream(rootCAPath)
                certStream.on('error', (err) => {
                    logRuntimeError('stream:ca-cert', 'CA certificate stream error:', getErrorMessage(err))
                    finishResponseWithProxyError(res, 500)
                })
                certStream.pipe(res)
                return
            }

            if (remoteAccess.enabled && requestUrl.pathname === '/_meddle/setup') {
                const setup = resolveSetupAddress(remoteAccess, requestUrl.hostname, serverPort, lanAddresses)
                const html = buildRemoteSetupHtml(
                    setup.host,
                    setup.port,
                    remoteAccess.interceptHttps,
                    !!remoteAccess.token,
                )
                res.writeHead(200, {
                    'Content-Type': 'text/html; charset=utf-8',
                    'Cache-Control': 'no-store',
                })
                res.end(html)
                return
            }

            if (isLoopbackAddress(req.socket.remoteAddress)) {
                handleLocalRequest(req, res, { expressApp, serverContext, ctx })
                return
            }

            const managementAuth = authorizeManagementRequest(req.socket.remoteAddress, req.headers, remoteAccess)
            if (managementAuth.allowed) {
                handleLocalRequest(req, res, { expressApp, serverContext, ctx })
                return
            }

            if (remoteAccess.enabled && requestUrl.pathname === '/') {
                const setup = resolveSetupAddress(remoteAccess, requestUrl.hostname, serverPort, lanAddresses)
                const html = buildRemoteSetupHtml(
                    setup.host,
                    setup.port,
                    remoteAccess.interceptHttps,
                    !!remoteAccess.token,
                )
                res.writeHead(200, {
                    'Content-Type': 'text/html; charset=utf-8',
                    'Cache-Control': 'no-store',
                })
                res.end(html)
                return
            }

            const managementStatus = managementAuth.statusCode || 403
            const managementHeaders: Record<string, string> = { 'Content-Type': 'text/plain; charset=utf-8' }
            if (managementStatus === 401) {
                managementHeaders['WWW-Authenticate'] = 'Basic realm="Meddle"'
            }
            res.writeHead(managementStatus, managementHeaders)
            res.end(managementStatus === 401
                ? 'Authentication required for remote management'
                : 'Remote access to the Meddle management interface is forbidden')
            return
        }

        const access = authorizeProxyClient(req.socket.remoteAddress, req.headers, remoteAccess)
        if (!access.allowed) {
            const headers: Record<string, string> = { 'Content-Type': 'text/plain; charset=utf-8' }
            if (access.statusCode === 407) headers['Proxy-Authenticate'] = 'Basic realm="Meddle"'
            res.writeHead(access.statusCode || 403, headers)
            res.end(access.message)
            return
        }

        const baseClientIdentity = clientIdentityResolver.resolve(req.socket.remoteAddress)
        const clientIdentity = await enrichClientIdentityWithApplication(
            baseClientIdentity,
            applicationIdentityResolver,
            { socket: req.socket, headers: req.headers },
        )
        ;(req as unknown as { _epClientIdentity?: unknown })._epClientIdentity = clientIdentity
        ;(req.socket as unknown as { _epClientIdentity?: unknown })._epClientIdentity = clientIdentity

        const source = req.url || '/'
        const method = req.method || 'GET'

        const mockRule = mockHandler.matchMockRule(source, method)
        if (mockRule && !pluginIntercept.shouldUsePluginMockForRequest(source, mockRule)) {
            mockHandler.sendMockResponse(req, res, mockRule, { method, source, target: source })
            return
        }

        const reqChunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => reqChunks.push(chunk))
        req.on('error', (err) => {
            logRuntimeError(`http:client-request:${getErrorKey(err)}`, 'HTTP client request error:', getErrorMessage(err))
            finishResponseWithProxyError(res, 400)
        })
        req.on('end', async () => {
            try {
                const reqBody = Buffer.concat(reqChunks)
                const legacyResolvedTarget = resolveTargetUrl(source, ctx.routeRules)
                if (legacyResolvedTarget && legacyResolvedTarget.startsWith('file://')) {
                    handleMapLocalRequest(ctx, req, res, source, legacyResolvedTarget)
                    return
                }
                const legacyTarget = legacyResolvedTarget || source
                const routeDecision = await decideRoute({
                    source,
                    method,
                    headers: req.headers as Record<string, string | string[]>,
                    reqBody,
                    legacyTarget,
                    requestPipeline: ctx.requestPipeline,
                    canUsePipelineExecuteForSource: pluginIntercept.canUsePipelineExecuteForSource,
                    observeShadowDecision: pluginIntercept.observeShadowDecision,
                    fallbackResolve: async () => ({ target: legacyTarget, shortCircuited: false, response: null }),
                })
                const target = routeDecision.target
                if (routeDecision.shortCircuited) {
                    sendShortResponse(res, routeDecision.response)
                    return
                }

                const url = new URL(target.startsWith('http') ? target : source, 'http://' + req.headers.host)
                const routeChanged = source !== url.href
                const startTime = Date.now()
                let upstreamFailureRecorded = false
                const failUpstream = (err: unknown) => {
                    if (upstreamFailureRecorded) {
                        finishResponseWithProxyError(res)
                        return
                    }
                    upstreamFailureRecorded = true
                    failProxyWithUpstreamError(res, {
                        method,
                        source,
                        target: url.href,
                        startTime,
                        clientIdentity: clientIdentity as unknown as Record<string, unknown>,
                        requestHeaders: req.headers,
                        reqBody,
                        err,
                    })
                }
                const proxyReq = http.request(url, { method, headers: stripProxyHeaders(req.headers) }, (proxyRes) => {
                    const resChunks: Buffer[] = []
                    const pluginResponseInterception = pluginIntercept.shouldInterceptResponse()
                    const streamingResponse = isStreamingResponse(proxyRes.headers as Record<string, string | string[] | undefined>)
                    const intercepting = pluginResponseInterception && !streamingResponse
                    let proxyResponseSettled = false
                    const handleProxyResponseError = (err: unknown) => {
                        if (proxyResponseSettled) return
                        proxyResponseSettled = true
                        pluginIntercept.emitLegacyErrorToPlugins('onBeforeResponse', err)
                        logRuntimeError(`http:proxy-response:${getErrorKey(err)}`, 'HTTP proxy response error:', getErrorMessage(err))
                        failUpstream(err)
                    }
                    if (routeChanged) proxyRes.headers['x-real-url'] = url.href
                    if (!intercepting) res.writeHead(proxyRes.statusCode || 200, proxyRes.headers)
                    proxyRes.on('data', (chunk: Buffer) => {
                        resChunks.push(chunk)
                        if (!intercepting) res.write(chunk)
                    })
                    proxyRes.on('error', handleProxyResponseError)
                    proxyRes.on('aborted', () => handleProxyResponseError(new Error('HTTP proxy response aborted')))
                    proxyRes.on('close', () => {
                        if (!proxyResponseSettled) handleProxyResponseError(new Error('HTTP proxy response closed before end'))
                    })
                    proxyRes.on('end', async () => {
                        if (proxyResponseSettled) return
                        proxyResponseSettled = true
                        try {
                            const resBody = Buffer.concat(resChunks)
                            let intercepted = false
                            if (intercepting) {
                                try {
                                    intercepted = await pluginIntercept.interceptResponseWithPlugins({
                                        req,
                                        res,
                                        source,
                                        target: url.href,
                                        startTime,
                                        statusCode: proxyRes.statusCode || 200,
                                        headers: proxyRes.headers,
                                        bodyBuffer: resBody,
                                        reqBody,
                                        inspectionMeta: routeDecision.meta,
                                    })
                                } catch (e) {
                                    console.error('[plugin] intercept error:', e)
                                }
                                if (!intercepted) {
                                    res.writeHead(proxyRes.statusCode || 200, proxyRes.headers)
                                    res.end(resBody)
                                }
                            } else {
                                res.end()
                            }

                            await recordCompletedProxyResponse({
                                ctx,
                                method,
                                source,
                                target: url.href,
                                startTime,
                                statusCode: proxyRes.statusCode || 200,
                                statusMessage: proxyRes.statusMessage,
                                requestHeaders: req.headers,
                                responseHeaders: proxyRes.headers,
                                reqBody,
                                resBody,
                                clientIdentity: clientIdentity as unknown as Record<string, unknown>,
                                inspectionStages: routeDecision.meta?._inspectionStages || [],
                                pluginResponseInterception,
                                emitLegacyResponse: (entry) => pluginIntercept.emitLegacyResponseToPlugins(entry),
                            })
                        } catch (err) {
                            pluginIntercept.emitLegacyErrorToPlugins('onBeforeResponse', err)
                            logRuntimeError(`http:response-handler:${getErrorKey(err)}`, 'HTTP proxy response handling error:', getErrorMessage(err))
                            failUpstream(err)
                        }
                    })
                })
                proxyReq.setTimeout(upstreamRequestTimeoutMs, () => {
                    const err = new Error(`上游连接超时: ${upstreamRequestTimeoutMs / 1000}s 内未收到 ${url.href} 的响应`) as Error & { code: string }
                    err.code = UPSTREAM_TIMEOUT_CODE
                    proxyReq.destroy(err)
                })
                proxyReq.on('error', (err: Error & { code?: string }) => {
                    pluginIntercept.emitLegacyErrorToPlugins('onBeforeResponse', err)
                    if (err && err.code === UPSTREAM_TIMEOUT_CODE) {
                        console.warn(`[proxy:upstream-timeout] ${getErrorMessage(err)}`)
                    } else {
                        logRuntimeError(`http:proxy-request:${getErrorKey(err)}`, 'HTTP proxy error:', getErrorMessage(err))
                    }
                    failUpstream(err)
                })
                proxyReq.write(reqBody)
                proxyReq.end()
            } catch (err) {
                pluginIntercept.emitLegacyErrorToPlugins('onBeforeResponse', err)
                logRuntimeError(`http:request-handler:${getErrorKey(err)}`, 'HTTP proxy request failed:', getErrorMessage(err))
                failProxyWithUpstreamError(res, {
                    method,
                    source,
                    target: source,
                    startTime: Date.now(),
                    clientIdentity: clientIdentity as unknown as Record<string, unknown>,
                    requestHeaders: req.headers,
                    err,
                })
            }
        })
    })

    proxyServer.on('connection', (socket: Socket) => {
        activeProxySockets.add(socket)
        socket.once('close', () => { activeProxySockets.delete(socket) })
    })

    // Use noServer to avoid double handleUpgrade with proxyServer.on('upgrade').
    const localWSServer = new WebSocketServer({ noServer: true })
    ctx.localWSServer = localWSServer
    localWSServer.on('connection', () => {})

    void (async () => {
        runAsyncUpdateCheck({ current: packageMeta.version })
        await ensureRootCA({ trustCheckAsync: true })
        await pluginBoot.bootstrapBuiltinPlugins()
        const port = await getFreePort()
        proxyServer.listen(port, remoteAccess.bindHost, async () => {
            const proxyUrl = `http://127.0.0.1:${port}`
            console.log(chalk.green('代理服务器已启动:'), chalk.cyan(proxyUrl))
            proxyDebug('proxy-server start on ' + chalk.green(proxyUrl))
            proxyDebug('plugin pipeline mode: ' + chalk.cyan(ctx.requestPipeline.mode))
            if (ctx.requestPipeline.mode === 'on') {
                proxyDebug('plugin on host allowlist: ' + (ctx.PLUGIN_ON_HOSTS.size > 0 ? Array.from(ctx.PLUGIN_ON_HOSTS).join(',') : '(all)'))
            }
            const mcpFile = path.join(ctx.meddleDir, 'mcp-proxy-url.json')
            const mcpData: Record<string, unknown> = { proxyUrl, pid: process.pid, startedAt: new Date().toISOString() }
            if (process.env.MEDDLE_OPEN_CHROMEDEVTOOLS) mcpData.remoteDebuggingPort = 9222
            fs.writeFileSync(mcpFile, JSON.stringify(mcpData), 'utf8')

            if (ctx.AUTO_OPEN) {
                const proxyAddr = `127.0.0.1:${port}`
                const remotePort = process.env.MEDDLE_OPEN_CHROMEDEVTOOLS ? 9222 : undefined
                const opened = await openBrowserWithProxy(proxyUrl, proxyAddr, ctx.meddleDir, remotePort).catch(() => false)
                if (opened) {
                    console.log(chalk.green('已启动浏览器（代理:'), proxyAddr + chalk.green(')'))
                } else {
                    console.log(chalk.yellow('浏览器并未启动，请手动打开'), chalk.cyan(proxyUrl), chalk.yellow('并设置代理'), proxyAddr)
                }
            }
            if (remoteAccess.enabled) {
                console.log(chalk.green('远程代理已启用，HTTPS 解密:'), remoteAccess.interceptHttps ? '开启' : '关闭')
                if (lanAddresses.length === 0) {
                    console.log(chalk.yellow('未发现可用的局域网 IPv4 地址'))
                }
                for (const address of lanAddresses) {
                    console.log(chalk.cyan(`手机配置入口: http://${address}:${port}/`))
                    console.log(chalk.cyan(`代理服务器: ${address}:${port}`))
                }
                if (remoteAccess.token) {
                    console.log(chalk.green('代理认证已启用，用户名: meddle'))
                } else {
                    console.log(chalk.yellow('代理认证未启用，请仅在可信局域网中使用'))
                }
            }
        })
    })()

    proxyServer.on('connect', async (req: http.IncomingMessage, socket: Socket, head: Buffer) => {
        socket.on('error', (err) => {
            if (!isExpectedSocketError(err)) proxyDebug('client CONNECT socket error', req.url, err.message)
        })

        const access = authorizeProxyClient(socket.remoteAddress, req.headers, remoteAccess)
        if (!access.allowed) {
            const authenticate = access.statusCode === 407
                ? 'Proxy-Authenticate: Basic realm="Meddle"\r\n'
                : ''
            socket.end(`HTTP/1.1 ${access.statusCode} ${access.message}\r\n${authenticate}Connection: close\r\n\r\n`)
            return
        }

        const authority = parseConnectAuthority(req.url || '')
        if (!authority) {
            socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
            return
        }
        const originHost = authority.host
        const baseClientIdentity = clientIdentityResolver.resolve(socket.remoteAddress)
        const clientIdentity = await enrichClientIdentityWithApplication(
            baseClientIdentity,
            applicationIdentityResolver,
            { socket },
        )
        const needDecrypt = remoteAccess.interceptHttps
            || !!resolveTargetUrl(`https://${req.url}/`, ctx.routeRules)
        proxyDebug('received connect request....', needDecrypt ? '(decrypt)' : '(tunnel)')

        socket.on('end', () => {})

        if (!needDecrypt) {
            const { host, port } = authority
            const connection = connect({ host, port }, () => {
                establishConnectTunnel(socket, connection, head)
            })
            connection.on('error', (err) => {
                if (!isExpectedSocketError(err)) {
                    proxyDebug('tunnel connect error', host + ':' + port, err.message)
                }
                if (!socket.destroyed) {
                    try { socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n') } catch { /* ignore */ }
                }
            })
            return
        }

        function createHttpsServerByCert(): Promise<http2.Http2SecureServer> {
            return new Promise((resolve, reject) => {
                crtMgr.getCertificate(originHost, (error, key, crt) => {
                    if (error) return reject(error)
                    const clientIdentityRegistry = createMitmClientIdentityRegistry()
                    const server = http2.createSecureServer({ cert: crt, key, allowHTTP1: true }, async (req, res) => {
                        const inheritedClientIdentity = getRequestClientIdentity(req as unknown as { socket?: { _epClientIdentity?: unknown } })
                        const requestClientIdentity = await enrichClientIdentityWithApplication(
                            inheritedClientIdentity,
                            applicationIdentityResolver,
                            { headers: req.headers as Record<string, string | string[] | undefined> },
                        )
                        ;(req as unknown as { _epClientIdentity?: unknown })._epClientIdentity = requestClientIdentity
                        ;(req.socket as unknown as { _epClientIdentity?: unknown })._epClientIdentity = requestClientIdentity
                        const source = 'https://' + (req.headers.host || req.authority || originHost) + req.url
                        const method = req.method || 'GET'

                        const mockRule = mockHandler.matchMockRule(source, method)
                        if (mockRule && !pluginIntercept.shouldUsePluginMockForRequest(source, mockRule)) {
                            mockHandler.sendMockResponse(req, res, mockRule, { method, source, target: source })
                            return
                        }

                        const reqChunks: Buffer[] = []
                        req.on('data', (chunk: Buffer) => reqChunks.push(chunk))
                        req.on('error', (err) => {
                            logRuntimeError(`https:client-request:${getErrorKey(err)}`, 'HTTPS client request error:', getErrorMessage(err))
                            finishResponseWithProxyError(res, 400)
                        })
                        req.on('end', async () => {
                            try {
                                const reqBody = Buffer.concat(reqChunks)
                                const legacyResolvedTarget = resolveTargetUrl(source, ctx.routeRules)
                                if (legacyResolvedTarget && legacyResolvedTarget.startsWith('file://')) {
                                    handleMapLocalRequest(ctx, req, res, source, legacyResolvedTarget)
                                    return
                                }
                                const legacyTarget = legacyResolvedTarget || source
                                const routeDecision = await decideRoute({
                                    source,
                                    method,
                                    headers: req.headers as Record<string, any>,
                                    reqBody,
                                    legacyTarget,
                                    requestPipeline: ctx.requestPipeline,
                                    canUsePipelineExecuteForSource: pluginIntercept.canUsePipelineExecuteForSource,
                                    observeShadowDecision: pluginIntercept.observeShadowDecision,
                                    fallbackResolve: async () => ({ target: legacyTarget, shortCircuited: false, response: null }),
                                })
                                const target = routeDecision.target
                                if (routeDecision.shortCircuited) {
                                    sendShortResponse(res as unknown as http.ServerResponse, routeDecision.response)
                                    return
                                }

                                const routeChanged = source !== target
                                const startTime = Date.now()
                                let upstreamFailureRecorded = false
                                const failUpstream = (err: unknown) => {
                                    if (upstreamFailureRecorded) {
                                        finishResponseWithProxyError(res)
                                        return
                                    }
                                    upstreamFailureRecorded = true
                                    failProxyWithUpstreamError(res, {
                                        method,
                                        source,
                                        target,
                                        startTime,
                                        clientIdentity: requestClientIdentity as unknown as Record<string, unknown>,
                                        requestHeaders: req.headers as Record<string, string | string[] | undefined>,
                                        reqBody,
                                        err,
                                    })
                                }
                                try {
                                    const proxyRes = await makeProxyRequest(
                                        target,
                                        method,
                                        stripProxyHeaders(req.headers as Record<string, any>),
                                        reqBody,
                                    )
                                    const resChunks: Buffer[] = []
                                    const pluginResponseInterception = pluginIntercept.shouldInterceptResponse()
                                    const streamingResponse = isStreamingResponse(proxyRes.headers as Record<string, string | string[] | undefined>)
                                    const intercepting = pluginResponseInterception && !streamingResponse
                                    let proxyResponseSettled = false
                                    const handleProxyResponseError = (err: unknown) => {
                                        if (proxyResponseSettled) return
                                        proxyResponseSettled = true
                                        pluginIntercept.emitLegacyErrorToPlugins('onBeforeResponse', err)
                                        logRuntimeError(`https:upstream-stream:${originHost}:${getErrorKey(err)}`, '[proxy] upstream stream %s: %s', originHost + req.url, getErrorMessage(err))
                                        failUpstream(err)
                                    }
                                    if (routeChanged) proxyRes.headers['x-real-url'] = target
                                    if (!intercepting) res.writeHead(proxyRes.statusCode, cleanHeadersForH2(proxyRes.headers))

                                    proxyRes.stream.on('data', (chunk: Buffer) => {
                                        resChunks.push(chunk)
                                        if (!intercepting) res.write(chunk)
                                    })
                                    proxyRes.stream.on('error', handleProxyResponseError)
                                    proxyRes.stream.on('aborted', () => handleProxyResponseError(new Error('upstream stream aborted')))
                                    proxyRes.stream.on('close', () => {
                                        if (!proxyResponseSettled) handleProxyResponseError(new Error('upstream stream closed before end'))
                                    })
                                    proxyRes.stream.on('end', async () => {
                                        if (proxyResponseSettled) return
                                        proxyResponseSettled = true
                                        try {
                                            const resBody = Buffer.concat(resChunks)
                                            let intercepted = false
                                            if (intercepting) {
                                                try {
                                                    intercepted = await pluginIntercept.interceptResponseWithPlugins({
                                                        req,
                                                        res,
                                                        source,
                                                        target,
                                                        startTime,
                                                        statusCode: proxyRes.statusCode,
                                                        headers: proxyRes.headers,
                                                        bodyBuffer: resBody,
                                                        reqBody,
                                                        inspectionMeta: routeDecision.meta,
                                                        cleanHeaders: cleanHeadersForH2,
                                                    })
                                                } catch (e) {
                                                    console.error('[plugin] intercept error (HTTPS):', e)
                                                }
                                                if (!intercepted) {
                                                    res.writeHead(proxyRes.statusCode, cleanHeadersForH2(proxyRes.headers))
                                                    res.end(resBody)
                                                }
                                            } else {
                                                res.end()
                                            }

                                            await recordCompletedProxyResponse({
                                                ctx,
                                                method,
                                                source,
                                                target,
                                                startTime,
                                                protocol: proxyRes.protocol,
                                                statusCode: proxyRes.statusCode,
                                                statusMessage: proxyRes.statusMessage,
                                                requestHeaders: req.headers as Record<string, string | string[] | undefined>,
                                                responseHeaders: proxyRes.headers,
                                                reqBody,
                                                resBody,
                                                clientIdentity: requestClientIdentity as unknown as Record<string, unknown>,
                                                inspectionStages: routeDecision.meta?._inspectionStages || [],
                                                pluginResponseInterception,
                                                emitLegacyResponse: (entry) => pluginIntercept.emitLegacyResponseToPlugins(entry),
                                            })
                                        } catch (err) {
                                            pluginIntercept.emitLegacyErrorToPlugins('onBeforeResponse', err)
                                            logRuntimeError(`https:response-handler:${originHost}:${getErrorKey(err)}`, '[proxy] upstream response handling %s: %s', originHost + req.url, getErrorMessage(err))
                                            failUpstream(err)
                                        }
                                    })
                                } catch (err) {
                                    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code || '') : ''
                                    const isConnReset = code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'ECONNREFUSED'
                                    if (code === UPSTREAM_TIMEOUT_CODE) {
                                        console.warn(`[proxy:upstream-timeout] ${getErrorMessage(err)} → ${originHost}${req.url}`)
                                    } else if (isConnReset) {
                                        logRuntimeError(`https:upstream:${originHost}:${code}`, '[proxy] upstream %s %s: %s', originHost + req.url, code, getErrorMessage(err))
                                    } else {
                                        logRuntimeError(`https:upstream:${originHost}:${getErrorKey(err)}`, '[proxy] upstream %s: %s', originHost + req.url, getErrorMessage(err))
                                    }
                                    pluginIntercept.emitLegacyErrorToPlugins('onBeforeResponse', err)
                                    failUpstream(err)
                                }
                            } catch (err) {
                                pluginIntercept.emitLegacyErrorToPlugins('onBeforeResponse', err)
                                logRuntimeError(`https:request-handler:${originHost}:${getErrorKey(err)}`, '[proxy] HTTPS request handling %s: %s', originHost + req.url, getErrorMessage(err))
                                failProxyWithUpstreamError(res, {
                                    method,
                                    source,
                                    target: source,
                                    startTime: Date.now(),
                                    clientIdentity: requestClientIdentity as unknown as Record<string, unknown>,
                                    requestHeaders: req.headers as Record<string, string | string[] | undefined>,
                                    err,
                                })
                            }
                        })
                    })

                    const meta = getMitmMeta(server)
                    markMitmServerUsed(server)

                    server.on('error', (err) => {
                        if (!isExpectedSocketError(err)) {
                            proxyDebug('MITM server error', originHost, getErrorMessage(err))
                        }
                    })

                    meta.registerClientIdentity = (remotePort, identity) => {
                        clientIdentityRegistry.register(remotePort, identity as any)
                    }
                    server.on('secureConnection', (tlsSocket: TLSSocket) => {
                        wireMitmClientSocket(tlsSocket, {
                            onTrack: () => {
                                markMitmServerUsed(server)
                                meta.activeSockets.add(tlsSocket)
                            },
                            onUntrack: () => {
                                meta.activeSockets.delete(tlsSocket)
                                markMitmServerUsed(server)
                            },
                            attachIdentity: (sock) => clientIdentityRegistry.attach(sock),
                            onUnexpectedError: (err) => proxyDebug('MITM client socket error', originHost, getErrorMessage(err)),
                        })
                    })

                    const wss = new WebSocketServer({ noServer: true })
                    meta.wsServer = wss
                    server.on('upgrade', (upgradeReq, upgradeSocket, upgradeHead) => {
                        markMitmServerUsed(server)
                        upgradeSocket.on('error', (err: NodeJS.ErrnoException) => {
                            if (err.code !== 'ECONNRESET') proxyDebug('[ws] mitm upgrade socket error:', err.message)
                        })
                        if (handledUpgradeSockets.has(upgradeSocket)) return
                        handledUpgradeSockets.add(upgradeSocket)
                        wss.handleUpgrade(upgradeReq, upgradeSocket as Socket, upgradeHead, (ws) => {
                            const source = 'wss://' + (upgradeReq.headers.host || originHost) + (upgradeReq.url || '/')
                            const targetUrl = resolveTargetUrl(source, ctx.routeRules) || source

                            const outHeaders: Record<string, any> = { ...upgradeReq.headers }
                            try {
                                const u = new URL(targetUrl)
                                outHeaders.host = u.host
                                if (!outHeaders.origin) outHeaders.origin = u.origin
                            } catch { /* ignore */ }

                            const proxyWs = new WebSocket(targetUrl, ws.protocol || [], {
                                rejectUnauthorized: shouldRejectUnauthorizedUpstream(),
                                headers: outHeaders,
                            })
                            const OPEN = 1
                            const CONNECTING = 0
                            let closed = false
                            const clientBuffer: Array<{ data: RawData; isBinary: boolean }> = []
                            const safeClose = (sock: WebSocket, code?: number, reason?: Buffer | string) => {
                                try {
                                    if (sock.readyState === OPEN || sock.readyState === CONNECTING) sock.close(code, reason)
                                } catch { /* ignore */ }
                            }
                            const closePeer = (sock: WebSocket, code?: number, reason?: Buffer | string) => {
                                if (closed) return
                                closed = true
                                clientBuffer.length = 0
                                safeClose(sock, code, reason)
                            }
                            const safeSend = (sock: WebSocket, data: RawData, label: string, isBinary?: boolean) => {
                                if (sock.readyState !== OPEN) return
                                try {
                                    const cb = (err?: Error) => {
                                        if (err && err.message !== 'WebSocket is not open') proxyDebug(`[ws] ${label} send error: ${err.message}`)
                                    }
                                    if (typeof isBinary === 'boolean') {
                                        sock.send(data, { binary: isBinary }, cb)
                                    } else {
                                        sock.send(data, cb)
                                    }
                                } catch (e) {
                                    const msg = getErrorMessage(e)
                                    if (msg !== 'WebSocket is not open') proxyDebug(`[ws] ${label} send: ${msg}`)
                                }
                            }
                            const flushClientBuffer = () => {
                                while (clientBuffer.length) {
                                    const item = clientBuffer.shift()
                                    if (item) safeSend(proxyWs, item.data, 'upstream', item.isBinary)
                                }
                            }
                            ws.on('message', (data, isBinary) => {
                                const type = isBinary ? 'binary' : (typeof data === 'string' ? 'text' : 'unknown')
                                let preview = ''
                                if (typeof data === 'string') {
                                    try { preview = JSON.parse(data) ? '(valid json)' : '(text)' } catch { preview = '(text)' }
                                } else if (Buffer.isBuffer(data)) {
                                    preview = `(buffer ${data.length} bytes)`
                                }
                                proxyDebug(`[ws] client -> upstream: ${type} ${preview}`)
                                if (proxyWs.readyState === OPEN) {
                                    safeSend(proxyWs, data, 'upstream', isBinary)
                                } else if (proxyWs.readyState === CONNECTING) {
                                    if (clientBuffer.length >= MAX_WS_BUFFERED_MESSAGES) {
                                        closePeer(ws, 1011, 'upstream not ready')
                                        safeClose(proxyWs, 1011, 'upstream not ready')
                                        return
                                    }
                                    clientBuffer.push({ data, isBinary })
                                }
                            })
                            proxyWs.on('open', () => {
                                flushClientBuffer()
                                proxyWs.on('message', (data, isBinary) => {
                                    const type = isBinary ? 'binary' : (typeof data === 'string' ? 'text' : 'unknown')
                                    let preview = ''
                                    if (typeof data === 'string') {
                                        try { preview = JSON.parse(data) ? '(valid json)' : '(text)' } catch { preview = '(text)' }
                                    } else if (Buffer.isBuffer(data)) {
                                        preview = `(buffer ${data.length} bytes)`
                                    }
                                    proxyDebug(`[ws] upstream -> client: ${type} ${preview}`)
                                    safeSend(ws, data, 'client', isBinary)
                                })
                            })
                            proxyWs.on('error', (e) => {
                                proxyDebug(`[ws] upstream ${targetUrl} error: ${e.message}`)
                                closePeer(ws, 1011, 'upstream error')
                            })
                            proxyWs.on('close', (code, reason) => {
                                closePeer(ws, code, reason)
                            })
                            ws.on('error', (e) => { proxyDebug(`[ws] client error: ${e.message}`) })
                            ws.on('close', (code, reason) => {
                                _debug('log')('ws close', code, reason)
                                closePeer(proxyWs, code, reason)
                            })
                        })
                    })

                    resolve(server)
                })
            })
        }

        function connectToLocalHttpsServer(server: http2.Http2SecureServer): void {
            markMitmServerUsed(server)
            const address = server.address()
            const port = address && typeof address === 'object' ? address.port : 0
            const connection = connect({
                host: '127.0.0.1',
                port,
            }, () => {
                getMitmMeta(server).registerClientIdentity?.(
                    connection.localPort,
                    clientIdentity as unknown as Record<string, unknown>,
                )
                establishConnectTunnel(socket, connection, head)
            })
            connection.on('error', (err) => {
                if (!isExpectedSocketError(err)) {
                    proxyDebug('local MITM connection error', originHost, getErrorMessage(err))
                }
                if (!socket.destroyed) socket.destroy()
            })
        }

        try {
            let server = ctx.httpsServerMap.get(originHost) as http2.Http2SecureServer | undefined
            if (!server) {
                const port = await getFreePort()
                server = await createHttpsServerByCert()
                const boundPort = await listenWithRetry(server, '127.0.0.1', port)
                proxyDebug('listening on ' + boundPort)
                ctx.httpsServerMap.set(originHost, server)
            } else {
                markMitmServerUsed(server)
            }

            if (server.listening) {
                connectToLocalHttpsServer(server)
            } else {
                server.once('listening', () => { connectToLocalHttpsServer(server!) })
            }
        } catch (err) {
            proxyDebug('MITM setup error', originHost, getErrorMessage(err))
            if (!socket.destroyed) {
                try { socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n') } catch { /* ignore */ }
            }
        }
    })

    proxyServer.on('upgrade', (req: http.IncomingMessage, socket: Socket, head: Buffer) => {
        socket.on('error', (err: NodeJS.ErrnoException) => {
            if (err.code !== 'ECONNRESET') proxyDebug('[ws] upgrade socket error:', err.message)
        })

        if (req.url === '/ws' || req.url?.startsWith('/ws?')) {
            const originCheck = isAllowedControlPlaneRequest(req.headers, { publicUrl: remoteAccess.publicUrl })
            if (!originCheck.allowed) {
                socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
                return
            }
            const wsAuth = authorizeManagementRequest(socket.remoteAddress, req.headers, remoteAccess)
            if (wsAuth.allowed) {
                if (handledUpgradeSockets.has(socket)) return
                handledUpgradeSockets.add(socket)
                localWSServer.handleUpgrade(req, socket, head, (ws) => {
                    localWSServer.emit('connection', ws, req)
                })
                return
            }
        }

        socket.destroy()
    })

    process.on('uncaughtException', (err) => {
        handleFatalError('uncaughtException', err)
    })

    process.on('unhandledRejection', (reason) => {
        handleFatalError('unhandledRejection', reason)
    })

    startRuntimeWatchdog()
}
