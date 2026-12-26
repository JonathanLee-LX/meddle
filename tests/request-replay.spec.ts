import * as http from 'http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ServerContext } from '../server/index'
import { createApp } from '../dist/server/index'
import { replayRecordedRequest } from '../dist/core/request-replay'
import type { ProxyContext, MockRuleEntry } from '../core/types'

const servers: http.Server[] = []

afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))))
})

async function listen(handler: http.RequestListener): Promise<string> {
    const server = http.createServer(handler)
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }
    return `http://127.0.0.1:${addr.port}`
}

function makeProxyCtx(mockRules: MockRuleEntry[] = []): ProxyContext {
    return {
        meddleDir: '/tmp',
        certDir: '/tmp',
        settingsPath: '/tmp/settings.json',
        AUTO_OPEN: false,
        REFACTOR_CONFIG: {} as any,
        INITIAL_PLUGIN_MODE: 'off',
        MAX_RECORD_SIZE: 100,
        MAX_DETAIL_SIZE: 100,
        MAX_BODY_SIZE: 1024 * 1024,
        MAX_DETAIL_BODY_SIZE: 64 * 1024,
        resolveDetailBodySizeBytes: () => 64 * 1024,
        SHADOW_WARN_MIN_SAMPLES: 10,
        SHADOW_WARN_DIFF_RATE: 0.5,
        PLUGIN_ON_HOSTS: new Set(),
        ENABLE_BUILTIN_ROUTER_PLUGIN: false,
        ENABLE_BUILTIN_LOGGER_PLUGIN: false,
        ENABLE_BUILTIN_MOCK_PLUGIN: false,
        pluginManager: {} as any,
        hookDispatcher: {} as any,
        requestPipeline: { mode: 'off', setMode: vi.fn() } as any,
        builtinLoggerPlugin: {} as any,
        shadowCompareTracker: {} as any,
        onModeGate: {} as any,
        pipelineGate: {} as any,
        routeRules: [],
        ruleMap: {},
        excludeMap: {},
        currentMocksPath: null,
        mockRules,
        mockIdSeq: mockRules.length + 1,
        proxyRecordArr: [],
        recordIdSeq: 1,
        proxyRecordDetailMap: new Map(),
        httpsServerMap: new Map(),
        localWSServer: null,
    }
}

function makeServerCtx(proxyCtx: ProxyContext, mockHandler: { matchMockRule: any; buildMockResponseForTest: any }): ServerContext {
    return {
        currentMocksPath: null,
        routeRules: proxyCtx.routeRules,
        ruleMap: {},
        excludeMap: {},
        proxyRecordArr: proxyCtx.proxyRecordArr,
        proxyRecordDetailMap: proxyCtx.proxyRecordDetailMap as any,
        recordIdSeq: proxyCtx.recordIdSeq,
        mockRules: proxyCtx.mockRules,
        mockIdSeq: proxyCtx.mockIdSeq,
        requestPipeline: { mode: 'off', setMode: vi.fn() },
        builtinLoggerPlugin: {},
        shadowCompareTracker: { reset: vi.fn(), getStats: () => ({ total: 0, diff: 0, diffRate: '0' }), record: () => false },
        onModeGate: { reset: vi.fn(), getStats: () => ({}), shouldAllow: () => true, setMode: vi.fn() },
        pluginManager: { getAll: () => [], getState: () => 'unknown', setState: vi.fn() },
        hookDispatcher: {},
        settingsPath: proxyCtx.settingsPath,
        meddleDir: proxyCtx.meddleDir,
        settings: {},
        loadMockRules: vi.fn(),
        saveMockRules: vi.fn(),
        reloadCustomPlugins: vi.fn().mockResolvedValue([]),
        logRuleMap: vi.fn(),
        reloadAllRuleFiles: vi.fn(),
        broadcastToAllClients: vi.fn(),
        appendProxyRecordFromPluginTest: vi.fn(),
        getMockFilePath: () => '/tmp/mocks.json',
        performConfigDiagnostics: () => ({ status: 'ok', checks: [], errors: [], warnings: [] }),
        loadSettingsSync: () => ({}),
        refreshClientAliases: vi.fn(),
        getRemoteAccessInfo: () => ({
            enabled: false,
            interceptHttps: false,
            authenticationRequired: false,
            proxyPort: null,
            localSetupPath: '/_meddle/setup',
            targets: [],
        }),
        getRuntimeHealth: () => ({
            generatedAt: Date.now(),
            status: 'ok',
            pid: process.pid,
            uptimeSec: 1,
            memory: process.memoryUsage(),
            cpu: { percent: 0, cores: 1, loadAverage: [0, 0, 0] },
            eventLoop: { meanMs: 0, maxMs: 0 },
            process: { fdCount: null, activeHandles: null, activeRequests: null },
            connections: { proxySockets: 0, mitmTlsSockets: 0, webSockets: 0, total: 0 },
            mitmServers: { count: 0, activeSockets: 0, items: [] },
            logs: null,
            watchdog: null,
            checks: [],
        }),
        replayRequest: (id) => replayRecordedRequest({ ctx: proxyCtx, recordId: id, mockHandler }),
    }
}

describe('POST /api/replay/:id', () => {
    it('replays a recorded upstream HTTP request and appends a new log entry and detail', async () => {
        let receivedMethod = ''
        let receivedBody = ''
        let receivedCustomHeader = ''
        const upstreamBase = await listen((req, res) => {
            receivedMethod = req.method || ''
            receivedCustomHeader = String(req.headers['x-replay-check'] || '')
            const chunks: Buffer[] = []
            req.on('data', (c: Buffer) => chunks.push(c))
            req.on('end', () => {
                receivedBody = Buffer.concat(chunks).toString('utf8')
                res.writeHead(201, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ ok: true, echoed: receivedBody }))
            })
        })

        const proxyCtx = makeProxyCtx()
        const sourceUrl = `${upstreamBase}/echo?a=1`
        proxyCtx.proxyRecordArr.push({
            id: 1,
            method: 'POST',
            source: sourceUrl,
            target: sourceUrl,
            time: '10:00:00',
            statusCode: 200,
        })
        proxyCtx.proxyRecordDetailMap.set(1, {
            method: 'POST',
            url: sourceUrl,
            statusCode: 200,
            requestHeaders: { 'content-type': 'application/json', 'x-replay-check': 'yes', 'content-length': '999' },
            requestBody: '{"hello":"world"}',
            responseHeaders: {},
            responseBody: '',
        })
        proxyCtx.recordIdSeq = 2

        const mockHandler = {
            matchMockRule: () => null,
            buildMockResponseForTest: vi.fn(),
        }
        const apiBase = await listen(createApp(makeServerCtx(proxyCtx, mockHandler)))

        const res = await fetch(`${apiBase}/api/replay/1`, { method: 'POST' })
        expect(res.status).toBe(200)
        const json = await res.json()
        expect(json.status).toBe('success')
        expect(json.recordId).toBe(2)
        expect(json.logData.statusCode).toBe(201)
        expect(receivedMethod).toBe('POST')
        expect(receivedCustomHeader).toBe('yes')
        expect(receivedBody).toBe('{"hello":"world"}')
        expect(proxyCtx.proxyRecordArr).toHaveLength(2)
        expect(proxyCtx.proxyRecordDetailMap.get(2)?.responseBody).toContain('echoed')
    })

    it('replays a matching Mock rule without hitting the network', async () => {
        const proxyCtx = makeProxyCtx()
        const sourceUrl = 'http://mocked.invalid/api/user'
        proxyCtx.proxyRecordArr.push({ id: 1, method: 'GET', source: sourceUrl, target: sourceUrl, time: '10:00:00' })
        proxyCtx.proxyRecordDetailMap.set(1, {
            method: 'GET',
            url: sourceUrl,
            statusCode: 200,
            requestHeaders: {},
            requestBody: '',
            responseHeaders: {},
            responseBody: '',
        })
        proxyCtx.recordIdSeq = 2

        const mockHandler = {
            matchMockRule: () => ({ id: 7, name: 'User Mock', urlPattern: 'mocked.invalid', method: 'GET', statusCode: 200, delay: 0, bodyType: 'inline', headers: {}, body: '{"name":"meddle"}', enabled: true }),
            buildMockResponseForTest: () => ({ statusCode: 200, headers: { 'content-type': 'application/json' }, body: '{"name":"meddle"}' }),
        }
        const apiBase = await listen(createApp(makeServerCtx(proxyCtx, mockHandler)))

        const res = await fetch(`${apiBase}/api/replay/1`, { method: 'POST' })
        expect(res.status).toBe(200)
        const json = await res.json()
        expect(json.logData.mock).toBe(true)
        expect(json.logData.target).toContain('User Mock')
        expect(proxyCtx.proxyRecordDetailMap.get(2)?.responseBody).toBe('{"name":"meddle"}')
    })

    it('returns 404 for unknown IDs and 400 for non-numeric IDs', async () => {
        const proxyCtx = makeProxyCtx()
        const mockHandler = { matchMockRule: () => null, buildMockResponseForTest: vi.fn() }
        const apiBase = await listen(createApp(makeServerCtx(proxyCtx, mockHandler)))

        expect((await fetch(`${apiBase}/api/replay/999`, { method: 'POST' })).status).toBe(404)
        expect((await fetch(`${apiBase}/api/replay/abc`, { method: 'POST' })).status).toBe(400)
    })
})
