import express, { Application } from 'express'

import { registerConfigRoutes } from './config'
import { registerPluginsRoutes } from './plugins'
import { registerRulesRoutes } from './rules'
import { registerLogsRoutes } from './logs'
import { registerMocksRoutes } from './mocks'
import { registerPipelineRoutes } from './pipeline'
import { registerRefactorRoutes } from './refactor'
import { registerRuleFilesRoutes, registerUiTokenRoute } from './rule-files'
import { registerAgentRoutes } from './agent/routes'
import { registerHealthRoutes } from './health'
import { registerSessionsRoutes } from './sessions'
import { registerAiRoutes } from './ai'
import { isAllowedControlPlaneRequest } from '../core/control-plane-security'
import { registerAppInfoRoutes } from './app-info'
import { registerJsonParseErrorHandler } from './json-parse-error'

export { INVALID_JSON_BODY, isJsonParseFailure, registerJsonParseErrorHandler } from './json-parse-error'

// RuleMap and ExcludeMap types from helpers
export type RuleMap = Record<string, string>;
export type ExcludeMap = Record<string, string[]>;

// Server context interface
export interface ServerContext {
    currentMocksPath: string | null
    routeRules?: Array<{ pattern: string; target: string; exclusions: string[] }>
    ruleMap: RuleMap
    excludeMap: ExcludeMap
    proxyRecordArr: Array<{
        id?: number
        method: string
        source: string
        target: string
        time: string
        statusCode?: number
        duration?: number
        clientType?: 'local' | 'remote' | 'plugin'
        clientIp?: string
        clientName?: string
        applicationName?: string
        applicationProcess?: string
        applicationPid?: number
        applicationPath?: string
        applicationBundleId?: string
        applicationIdentitySource?: 'local-process' | 'user-agent' | 'client-reported'
        applicationIdentityConfidence?: 'high' | 'medium' | 'low'
    }>
    proxyRecordDetailMap: Map<number, {
        requestHeaders: Record<string, string>
        requestBody?: string
        responseHeaders: Record<string, string>
        responseBody?: string
        statusCode: number
        statusMessage?: string
        method: string
        url: string
    }>
    recordIdSeq: number
    mockRules: Array<{
        id: number
        name: string
        urlPattern: string
        query?: string
        method: string
        statusCode: number
        delay: number
        bodyType: string
        headers: Record<string, string>
        body: string
        enabled: boolean
    }>
    mockIdSeq: number
    requestPipeline: {
        mode: string
        setMode: (mode: string) => void
    }
    builtinLoggerPlugin: {
        getSummary?: () => unknown
        getRecentEntries?: () => unknown[]
    }
    shadowCompareTracker: {
        reset: () => void
        getStats: () => {
            total: number
            diff: number
            diffRate: string
        }
        record: (opts: { method: string; source: string; baseTarget: string; observedTarget: string }) => boolean
    }
    onModeGate: {
        reset: () => void
        getStats: () => unknown
        shouldAllow: (host: string) => boolean
        setMode: (mode: string) => void
    }
    pluginManager: {
        getAll: () => Array<{
            manifest: {
                id: string
                name: string
                version: string
                hooks?: string[]
                permissions?: string[]
                priority?: number
            }
            [key: string]: unknown
        }>
        getState: (id: string) => string
        setState: (id: string, state: string) => void
    }
    hookDispatcher: {
        getPluginStats?: () => Record<string, unknown>
        getPermissionAuditSummary?: () => unknown
    }
    settingsPath: string
    meddleDir: string
    /** Meddle package name/version (root package.json — same source as `meddle --version`) */
    appInfo?: { name: string; version: string }
    settings: unknown
    loadMockRules: () => void
    saveMockRules: () => void
    /** Issue #120: throws (code MOCKS_FILE_INVALID) when the mocks file is unparseable. */
    assertMocksWritable?: () => void
    getMocksParseError?: () => { line: number | null; column: number | null; message: string } | null
    reloadCustomPlugins: () => Promise<unknown[]>
    /** Unload a loaded custom plugin from memory by id (does not touch disk). Resolves false if not a loaded custom plugin. */
    unloadCustomPlugin?: (pluginId: string) => Promise<boolean>
    logRuleMap: () => void
    reloadAllRuleFiles: () => void
    broadcastToAllClients: (data: unknown) => void
    appendProxyRecordFromPluginTest: (
        logData: {
            method: string
            source: string
            target: string
            time: string
            statusCode?: number
            duration?: number
            clientType?: 'local' | 'remote' | 'plugin'
            clientIp?: string
            clientName?: string
            applicationName?: string
            applicationProcess?: string
            applicationPid?: number
            applicationPath?: string
            applicationBundleId?: string
            applicationIdentitySource?: 'local-process' | 'user-agent' | 'client-reported'
            applicationIdentityConfidence?: 'high' | 'medium' | 'low'
            _fromPluginTest?: boolean
        },
        detail?: { requestHeaders: Record<string, string>; requestBody?: string; responseHeaders: Record<string, string>; responseBody?: string; statusCode: number; statusMessage?: string; method: string; url: string }
    ) => void
    getMockFilePath: () => string
    performConfigDiagnostics: () => {
        status: string
        checks: Array<{ name: string; status: string; path?: string; details?: unknown }>
        errors: string[]
        warnings: string[]
    }
    loadSettingsSync: () => unknown
    refreshClientAliases: () => void
    /** 供插件测试：解析路由得到目标 URL */
    resolveTargetUrlForTest?: (url: string) => string
    /** 供插件测试：该请求是否会走 request pipeline */
    canUsePipelineExecuteForTest?: (source: string) => boolean
    /** 供插件测试：匹配 Mock 规则 */
    matchMockRuleForTest?: (url: string, method: string) => { statusCode?: number; headers?: Record<string, string>; body?: string; bodyType?: string; name?: string; id?: number; urlPattern?: string; enabled?: boolean } | null
    /** 供插件测试：是否应对该请求使用 Mock（而非走插件 Mock） */
    shouldUseMockForTest?: (source: string, rule: unknown) => boolean
    /** 供插件测试：根据 Mock 规则构建响应对象 */
    buildMockResponseForTest?: (rule: unknown) => { statusCode: number; headers: Record<string, string>; body: string }
    /** 获取手机远程代理的地址与安全状态 */
    getRemoteAccessInfo: () => {
        enabled: boolean
        interceptHttps: boolean
        authenticationRequired: boolean
        proxyPort: number | null
        localSetupPath: string
        targets: Array<{
            address: string
            proxyUrl: string
            setupUrl: string
            certificateUrl: string
        }>
    }
    /** 重放一条已记录的请求 */
    replayRequest?: (id: number) => Promise<{
        recordId: number
        logData: ServerContext['proxyRecordArr'][number]
    }>
    /** 获取当前进程运行时健康状态 */
    getRuntimeHealth: () => {
        generatedAt: number
        status: 'ok' | 'degraded' | 'critical'
        pid: number
        uptimeSec: number
        memory: NodeJS.MemoryUsage
        cpu: { percent: number; cores: number; loadAverage: number[] }
        eventLoop: { meanMs: number; maxMs: number }
        process: { fdCount: number | null; activeHandles: number | null; activeRequests: number | null }
        connections: { proxySockets: number; mitmTlsSockets: number; webSockets: number; total: number }
        mitmServers: { count: number; activeSockets: number; items: Array<Record<string, unknown>> }
        logs: unknown
        watchdog: unknown
        checks: Array<{ name: string; status: string; value: number; limit: number; unit: string }>
    }
}

/**
 * Create an Express app that handles all API routes
 * @param serverContext - The server context containing all state and helpers
 * @returns Express app as a handler function compatible with (req, res) signature
 */
export function createApp(serverContext: ServerContext): Application {
    const app = express()

    // Block cross-site browser requests (CSRF) while still allowing headerless CLI/MCP/curl.
    app.use('/api', (req, res, next) => {
        const access = isAllowedControlPlaneRequest(req.headers, {
            publicUrl: process.env.MEDDLE_PUBLIC_URL,
        })
        if (!access.allowed) {
            res.status(403).json({
                error: '禁止跨源访问管理接口',
                code: 'CROSS_ORIGIN_FORBIDDEN',
            })
            return
        }
        next()
    })

    // Middleware to parse JSON bodies
    app.use(express.json({ limit: '50mb' }))
    app.use(express.urlencoded({ extended: true, limit: '50mb' }))

    // Register all API routes
    registerConfigRoutes(app, serverContext)
    registerPluginsRoutes(app, serverContext)
    registerRulesRoutes(app, serverContext)
    registerLogsRoutes(app, serverContext)
    registerMocksRoutes(app, serverContext)
    registerPipelineRoutes(app, serverContext)
    registerHealthRoutes(app, serverContext)
    registerAppInfoRoutes(app, serverContext)
    registerRefactorRoutes(app, serverContext)
    registerRuleFilesRoutes(app, serverContext)
    registerUiTokenRoute(app, serverContext)
    registerAgentRoutes(app, serverContext)
    registerSessionsRoutes(app, serverContext)
    registerAiRoutes(app, serverContext)

    registerJsonParseErrorHandler(app)

    // Export helper references for backward compatibility
    ;(app as unknown as { serverContext: ServerContext }).serverContext = serverContext

    return app
}
