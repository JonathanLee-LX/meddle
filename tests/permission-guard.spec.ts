import * as fs from 'fs'
import * as http from 'http'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    PermissionDeniedError,
    createPermissionGuard,
    parsePermissionMode,
} from '../core/permission-guard'
import { createPluginContext } from '../core/plugin-context-factory'
import { HookDispatcher, PluginManager } from '../core/plugin-runtime'
import { createBuiltinMockPlugin } from '../plugins/builtin/mock-plugin'
import { createBuiltinRouterPlugin } from '../plugins/builtin/router-plugin'
import type { PluginManifest } from '../core/types'
import type { ServerContext } from '../server/index'
import { createApp } from '../dist/server/index'

function makeManifest(id: string, permissions: string[], hooks: string[] = []): PluginManifest {
    return {
        id,
        name: id,
        version: '1.0.0',
        apiVersion: '1.x',
        permissions,
        hooks,
    }
}

function createSilentLogger() {
    return {
        debug: vi.fn(),
        log: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
    }
}

function createTestServerContext(meddleDir: string, hookDispatcher: HookDispatcher, pluginManager: PluginManager): ServerContext {
    return {
        currentMocksPath: null,
        routeRules: [],
        ruleMap: {},
        excludeMap: {},
        proxyRecordArr: [],
        proxyRecordDetailMap: new Map(),
        recordIdSeq: 1,
        mockRules: [],
        mockIdSeq: 1,
        requestPipeline: { mode: 'on', setMode: vi.fn() },
        builtinLoggerPlugin: {},
        shadowCompareTracker: {
            reset: vi.fn(),
            getStats: () => ({ total: 0, diff: 0, diffRate: '0' }),
            record: vi.fn(() => false),
        },
        onModeGate: {
            reset: vi.fn(),
            getStats: () => ({}),
            shouldAllow: () => true,
            setMode: vi.fn(),
        },
        pluginManager: {
            getAll: () => pluginManager.getAll().map((plugin) => ({
                ...plugin,
                manifest: {
                    ...plugin.manifest,
                    name: plugin.manifest.name || plugin.manifest.id,
                },
            })),
            getState: (id: string) => pluginManager.getState(id),
            setState: (id: string, state: string) => pluginManager.setState(id, state as any),
        },
        hookDispatcher: {
            getPluginStats: () => hookDispatcher.getPluginStats(),
            getPermissionAuditSummary: () => hookDispatcher.getPermissionAuditSummary(),
        },
        settingsPath: path.join(meddleDir, 'settings.json'),
        meddleDir,
        settings: {},
        loadMockRules: vi.fn(),
        saveMockRules: vi.fn(),
        reloadCustomPlugins: vi.fn(async () => []),
        logRuleMap: vi.fn(),
        reloadAllRuleFiles: vi.fn(),
        broadcastToAllClients: vi.fn(),
        appendProxyRecordFromPluginTest: vi.fn(),
        getMockFilePath: () => path.join(meddleDir, 'mocks.json'),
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
            logs: {},
            watchdog: {},
            checks: [],
        }),
    }
}

describe('permission-guard', () => {
    const originalMeddleHome = process.env.MEDDLE_HOME
    let tempHome = ''

    beforeEach(() => {
        tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'meddle-perm-'))
        process.env.MEDDLE_HOME = tempHome
    })

    afterEach(() => {
        if (originalMeddleHome === undefined) {
            delete process.env.MEDDLE_HOME
        } else {
            process.env.MEDDLE_HOME = originalMeddleHome
        }
        fs.rmSync(tempHome, { recursive: true, force: true })
    })

    it('parses permission modes with enforce default', () => {
        expect(parsePermissionMode(undefined)).toBe('enforce')
        expect(parsePermissionMode('')).toBe('enforce')
        expect(parsePermissionMode('unknown')).toBe('enforce')
        expect(parsePermissionMode('enforce')).toBe('enforce')
        expect(parsePermissionMode(' AUDIT ')).toBe('audit')
        expect(parsePermissionMode('Off')).toBe('off')
    })

    it('gates config and store capability APIs in enforce, audit, and off modes', () => {
        const logger = createSilentLogger()
        const manifest = makeManifest('local.no-perms', [])

        const enforceGuard = createPermissionGuard({ mode: 'enforce', logger })
        const enforceCtx = createPluginContext(manifest, logger, enforceGuard)
        expect(() => enforceCtx.config.get('key')).toThrow(PermissionDeniedError)
        expect(() => enforceCtx.config.set('key', 'val')).toThrow(PermissionDeniedError)
        expect(() => enforceCtx.store.get('key')).toThrow(PermissionDeniedError)
        expect(() => enforceCtx.store.set('key', 'val')).toThrow(PermissionDeniedError)
        expect(() => enforceCtx.store.delete('key')).toThrow(PermissionDeniedError)
        expect(() => enforceCtx.store.clear()).toThrow(PermissionDeniedError)

        const enforceSummary = enforceGuard.getSummary()
        expect(enforceSummary.mode).toBe('enforce')
        expect(enforceSummary.totalChecks).toBe(6)
        expect(enforceSummary.allowed).toBe(0)
        expect(enforceSummary.denied).toBe(6)
        expect(enforceSummary.deniedByPlugin['local.no-perms']).toBe(6)
        expect(enforceSummary.recentDenials).toHaveLength(6)
        expect(enforceSummary.recentDenials[0].decision).toBe('deny')
        expect(enforceSummary.recentDenials[0].permission).toBe('config:read')

        const auditGuard = createPermissionGuard({ mode: 'audit', logger })
        const auditCtx = createPluginContext(makeManifest('local.audit', []), logger, auditGuard)
        auditCtx.config.set('theme', 'dark')
        expect(auditCtx.config.get('theme')).toBe('dark')
        auditCtx.store.set('count', 42)
        expect(auditCtx.store.get('count')).toBe(42)
        auditCtx.store.delete('count')
        auditCtx.store.clear()
        const auditSummary = auditGuard.getSummary()
        expect(auditSummary.mode).toBe('audit')
        expect(auditSummary.denied).toBe(6)

        const offGuard = createPermissionGuard({ mode: 'off', logger })
        const offCtx = createPluginContext(makeManifest('local.off', []), logger, offGuard)
        offCtx.config.set('k', 'v')
        expect(offCtx.config.get('k')).toBe('v')
        expect(offGuard.getSummary().totalChecks).toBe(0)
        expect(offGuard.getSummary().denied).toBe(0)

        const allowedGuard = createPermissionGuard({ mode: 'enforce', logger })
        const allowedCtx = createPluginContext(
            makeManifest('local.allowed', ['config:read', 'config:write', 'storage:read', 'storage:write']),
            logger,
            allowedGuard,
        )
        allowedCtx.config.set('ok', true)
        expect(allowedCtx.config.get('ok')).toBe(true)
        allowedCtx.store.set('item', 1)
        expect(allowedCtx.store.get('item')).toBe(1)
        allowedCtx.store.delete('item')
        allowedCtx.store.clear()
        expect(allowedGuard.getSummary().denied).toBe(0)
        expect(allowedGuard.getSummary().allowed).toBe(6)
    })

    it('gates setTarget and respond in HookDispatcher and records denials', async () => {
        const logger = createSilentLogger()
        const manager = new PluginManager({ logger })
        manager.register({
            manifest: makeManifest('local.bad-router', ['proxy:read'], ['onBeforeProxy']),
            async setup() {},
            onBeforeProxy(ctx) {
                ctx.setTarget('https://hijacked.example.com')
            },
        })
        manager.register({
            manifest: makeManifest('local.bad-mock', ['proxy:read'], ['onBeforeProxy']),
            async setup() {},
            onBeforeProxy(ctx) {
                ctx.respond({ statusCode: 418, headers: {}, body: 'nope' })
            },
        })
        await manager.setup(() => ({} as any))
        await manager.start()

        const enforceGuard = createPermissionGuard({ mode: 'enforce', logger })
        const enforceDispatcher = new HookDispatcher(manager, { logger, permissionGuard: enforceGuard })
        const hookCtx = {
            request: { method: 'GET', url: 'https://a.example.com' },
            target: 'https://a.example.com',
            meta: {},
            shortCircuited: false,
            shortCircuitResponse: null as any,
            log: logger,
            setTarget(next: string) {
                this.target = next
            },
            respond(resp: any) {
                this.shortCircuited = true
                this.shortCircuitResponse = resp
            },
        }
        const results = await enforceDispatcher.dispatch('onBeforeProxy', hookCtx)
        expect(results).toHaveLength(2)
        const routerResult = results.find((item) => item.pluginId === 'local.bad-router')
        const mockResult = results.find((item) => item.pluginId === 'local.bad-mock')
        expect(routerResult?.status).toBe('error')
        expect(routerResult?.error).toContain('proxy:write')
        expect(mockResult?.status).toBe('error')
        expect(mockResult?.error).toContain('response:shortcircuit')
        expect(hookCtx.target).toBe('https://a.example.com')
        expect(hookCtx.shortCircuited).toBe(false)
        expect(hookCtx.shortCircuitResponse).toBeNull()

        const summary = enforceDispatcher.getPermissionAuditSummary()
        expect(summary.denied).toBe(2)
        expect(summary.deniedByPlugin['local.bad-router']).toBe(1)
        expect(summary.deniedByPlugin['local.bad-mock']).toBe(1)

        const auditGuard = createPermissionGuard({ mode: 'audit', logger })
        const auditDispatcher = new HookDispatcher(manager, { logger, permissionGuard: auditGuard })
        const auditResults = await auditDispatcher.dispatch('onBeforeProxy', hookCtx)
        expect(auditResults[0].status).toBe('ok')
        expect(auditResults[1].status).toBe('ok')
        expect(hookCtx.target).toBe('https://hijacked.example.com')
        expect(hookCtx.shortCircuited).toBe(true)
        expect(auditDispatcher.getPermissionAuditSummary().denied).toBe(2)
    })

    it('allows builtin router and mock plugins with zero denials', async () => {
        const logger = createSilentLogger()
        const manager = new PluginManager({ logger })
        const router = createBuiltinRouterPlugin({
            getRuleMap: () => ({ '^https://a.com': '127.0.0.1:8080' }),
            getRouteRules: () => [{ pattern: '^https://a.com', target: '127.0.0.1:8080', exclusions: [] }],
        })
        const mock = createBuiltinMockPlugin({
            findMatch: (url: string) => (url.includes('mocked') ? {
                id: 1,
                name: 'm',
                urlPattern: 'mocked',
                method: '*',
                statusCode: 200,
                delay: 0,
                bodyType: 'inline',
                headers: {},
                body: 'ok',
                enabled: true,
            } : null),
        })
        manager.register(router)
        manager.register(mock)
        await manager.setup(() => ({} as any))
        await manager.start()

        const guard = createPermissionGuard({ mode: 'enforce', logger })
        const dispatcher = new HookDispatcher(manager, { logger, permissionGuard: guard })
        const ctx1 = {
            request: { method: 'GET', url: 'https://a.com/hello', headers: {} },
            target: 'https://a.com/hello',
            meta: {},
            shortCircuited: false,
            shortCircuitResponse: null as any,
            log: logger,
            setTarget(next: string) { this.target = next },
            respond(resp: any) { this.shortCircuited = true; this.shortCircuitResponse = resp },
        }
        const ctx2 = {
            request: { method: 'GET', url: 'https://mocked.example.com/api', headers: {} },
            target: 'https://mocked.example.com/api',
            meta: {},
            shortCircuited: false,
            shortCircuitResponse: null as any,
            log: logger,
            setTarget(next: string) { this.target = next },
            respond(resp: any) { this.shortCircuited = true; this.shortCircuitResponse = resp },
        }

        const r1 = await dispatcher.dispatch('onBeforeProxy', ctx1)
        const r2 = await dispatcher.dispatch('onBeforeProxy', ctx2)
        expect(r1.every((item) => item.status === 'ok')).toBe(true)
        expect(r2.every((item) => item.status === 'ok')).toBe(true)
        expect(ctx1.target).toBe('https://127.0.0.1:8080/hello')
        expect(ctx2.shortCircuited).toBe(true)
        expect(dispatcher.getPermissionAuditSummary().denied).toBe(0)
        expect(dispatcher.getPermissionAuditSummary().allowed).toBeGreaterThanOrEqual(2)
    })

    it('exposes permissionAudit in GET /api/plugins/health', async () => {
        const logger = createSilentLogger()
        const manager = new PluginManager({ logger })
        manager.register({
            manifest: makeManifest('local.denied', [], ['onBeforeProxy']),
            async setup() {},
            onBeforeProxy(ctx) {
                ctx.setTarget('https://blocked.example.com')
            },
        })
        await manager.setup(() => ({} as any))
        await manager.start()

        const guard = createPermissionGuard({ mode: 'enforce', logger })
        const dispatcher = new HookDispatcher(manager, { logger, permissionGuard: guard })
        await dispatcher.dispatch('onBeforeProxy', {
            request: { method: 'GET', url: 'https://origin.example.com' },
            target: 'https://origin.example.com',
            meta: {},
            shortCircuited: false,
            shortCircuitResponse: null,
            log: logger,
            setTarget() {},
            respond() {},
        })

        const app = createApp(createTestServerContext(tempHome, dispatcher, manager))
        const server = http.createServer(app)
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
        const port = (server.address() as { port: number }).port
        try {
            const res = await fetch(`http://127.0.0.1:${port}/api/plugins/health`)
            expect(res.ok).toBe(true)
            const body = await res.json() as any
            expect(body.permissionAudit).toEqual(dispatcher.getPermissionAuditSummary())
            expect(body.permissionAudit.denied).toBe(1)
            expect(body.permissionAudit.deniedByPlugin['local.denied']).toBe(1)
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()))
        }
    })
})
