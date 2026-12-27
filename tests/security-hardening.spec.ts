import * as fs from 'fs'
import * as http from 'http'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ServerContext } from '../server/index'
import { createApp } from '../dist/server/index'
import { resolveSafePluginPath } from '../dist/server/plugins'
import { isAllowedControlPlaneRequest } from '../dist/core/control-plane-security'

function createTestContext(meddleDir: string): ServerContext {
    const pluginStates = new Map<string, string>([['local.demo', 'running']])
    const plugins = [
        {
            manifest: {
                id: 'local.demo',
                name: 'Demo Plugin',
                version: '1.0.0',
                hooks: ['onBeforeProxy'],
                permissions: [],
                priority: 100,
            },
        },
    ]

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
        requestPipeline: { mode: 'off', setMode: vi.fn() },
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
            getAll: () => plugins,
            getState: (id: string) => pluginStates.get(id) || 'unknown',
            setState: (id: string, state: string) => {
                pluginStates.set(id, state)
            },
        },
        hookDispatcher: {},
        settingsPath: path.join(meddleDir, 'settings.json'),
        meddleDir,
        settings: {},
        loadMockRules: vi.fn(),
        saveMockRules: vi.fn(),
        reloadCustomPlugins: vi.fn().mockResolvedValue([]),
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
            logs: null,
            watchdog: null,
            checks: [],
        }),
    }
}

async function startServer(ctx: ServerContext): Promise<{ base: string; host: string; close: () => Promise<void> }> {
    const app = createApp(ctx)
    const server = http.createServer(app)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }
    const host = `127.0.0.1:${addr.port}`
    return {
        base: `http://${host}`,
        host,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    }
}

async function req(
    base: string,
    method: string,
    pathname: string,
    opts?: { body?: unknown; headers?: Record<string, string> },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; json: any }> {
    return new Promise((resolve, reject) => {
        const url = new URL(pathname, base)
        const headers: Record<string, string> = { ...(opts?.headers || {}) }
        let payload: string | undefined
        if (opts?.body !== undefined) {
            payload = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body)
            if (!headers['Content-Type']) headers['Content-Type'] = 'application/json'
            headers['Content-Length'] = String(Buffer.byteLength(payload))
        }
        const request = http.request(url, { method, headers }, (res) => {
            const chunks: Buffer[] = []
            res.on('data', (c: Buffer) => chunks.push(c))
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8')
                let json: any = null
                try { json = JSON.parse(text) } catch { /* not json */ }
                resolve({ status: res.statusCode || 0, headers: res.headers, text, json })
            })
        })
        request.on('error', reject)
        if (payload !== undefined) request.write(payload)
        request.end()
    })
}

describe('security hardening', () => {
    let tempDir: string
    let siblingDir: string
    let server: { base: string; host: string; close: () => Promise<void> }
    let ctx: ServerContext

    beforeEach(async () => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meddle-sec-'))
        siblingDir = path.join(tempDir, 'plugins-evil')
        fs.mkdirSync(path.join(tempDir, 'plugins'), { recursive: true })
        fs.mkdirSync(siblingDir, { recursive: true })
        fs.mkdirSync(path.join(tempDir, 'route-rules'), { recursive: true })
        fs.writeFileSync(path.join(siblingDir, 'escape.js'), 'module.exports = {}')
        fs.writeFileSync(path.join(tempDir, 'secret.txt'), 'TOP_SECRET')
        fs.writeFileSync(path.join(tempDir, 'route-rules', 'valid.txt'), 'a.com 127.0.0.1:3000\n')
        ctx = createTestContext(tempDir)
        server = await startServer(ctx)
    })

    afterEach(async () => {
        await server.close()
        fs.rmSync(tempDir, { recursive: true, force: true })
    })

    describe('resolveSafePluginPath', () => {
        it('accepts plain .js and .ts filenames inside pluginsDir', () => {
            const pluginsDir = path.join(tempDir, 'plugins')
            expect(resolveSafePluginPath(pluginsDir, 'my-plugin.js')).toBe(path.join(pluginsDir, 'my-plugin.js'))
            expect(resolveSafePluginPath(pluginsDir, 'my-plugin.ts')).toBe(path.join(pluginsDir, 'my-plugin.ts'))
        })

        it('rejects traversal, separators, sibling prefixes, dot names, null bytes, and non-js/ts extensions', () => {
            const pluginsDir = path.join(tempDir, 'plugins')
            for (const bad of [
                '',
                '   ',
                '.',
                '..',
                '../evil.js',
                '../plugins-evil/escape.js',
                '/etc/passwd',
                'sub/plugin.js',
                'sub\\plugin.js',
                'evil.js\0.txt',
                'evil.sh',
                'README.md',
                123,
                null,
            ]) {
                expect(resolveSafePluginPath(pluginsDir, bad)).toBeNull()
            }
        })
    })

    describe('plugin file API path traversal & input validation', () => {
        it('rejects path traversal and invalid payloads on POST /api/plugins/save', async () => {
            expect((await req(server.base, 'POST', '/api/plugins/save', { body: { filename: '../pwn.js', code: 'x' } })).status).toBe(403)
            expect((await req(server.base, 'POST', '/api/plugins/save', { body: { filename: '../plugins-evil/escape.js', code: 'x' } })).status).toBe(403)
            expect((await req(server.base, 'POST', '/api/plugins/save', { body: { filename: path.join(tempDir, 'abs.js'), code: 'x' } })).status).toBe(403)
            expect((await req(server.base, 'POST', '/api/plugins/save', { body: { filename: 'bad.sh', code: 'x' } })).status).toBe(403)
            expect((await req(server.base, 'POST', '/api/plugins/save', { body: { filename: 123, code: 'x' } })).status).toBe(400)
            expect((await req(server.base, 'POST', '/api/plugins/save', { body: { filename: 'ok.js' } })).status).toBe(400)
            expect(fs.existsSync(path.join(tempDir, 'pwn.js'))).toBe(false)
        })

        it('rejects traversal and sibling-prefix escapes on GET/PUT/DELETE /api/plugins/custom/:filename', async () => {
            for (const encoded of [
                encodeURIComponent('../plugins-evil/escape.js'),
                encodeURIComponent('../secret.txt'),
                encodeURIComponent('/etc/passwd'),
            ]) {
                expect((await req(server.base, 'GET', `/api/plugins/custom/${encoded}/code`)).status).toBe(403)
                expect((await req(server.base, 'PUT', `/api/plugins/custom/${encoded}/code`, { body: { code: 'x' } })).status).toBe(403)
                expect((await req(server.base, 'DELETE', `/api/plugins/custom/${encoded}`)).status).toBe(403)
            }
            expect((await req(server.base, 'GET', '/api/plugins/custom/%E0%A4%A/code')).status).toBe(400)
            expect(fs.existsSync(path.join(siblingDir, 'escape.js'))).toBe(true)
        })

        it('allows normal save, read, update, and delete for a valid .js plugin', async () => {
            const saved = await req(server.base, 'POST', '/api/plugins/save', { body: { filename: 'ok.js', code: 'module.exports = { v: 1 }' } })
            expect(saved.status).toBe(200)
            const read = await req(server.base, 'GET', '/api/plugins/custom/ok.js/code')
            expect(read.status).toBe(200)
            expect(read.json.code).toBe('module.exports = { v: 1 }')
            const updated = await req(server.base, 'PUT', '/api/plugins/custom/ok.js/code', { body: { code: 'module.exports = { v: 2 }' } })
            expect(updated.status).toBe(200)
            const deleted = await req(server.base, 'DELETE', '/api/plugins/custom/ok.js')
            expect(deleted.status).toBe(200)
            expect(fs.existsSync(path.join(tempDir, 'plugins', 'ok.js'))).toBe(false)
        })
    })

    describe('rule-files API path traversal protection', () => {
        it('rejects traversal params on all /api/rule-files/:name routes', async () => {
            const traversal = encodeURIComponent('../secret')
            expect((await req(server.base, 'GET', `/api/rule-files/${traversal}/content`)).status).toBe(403)
            expect((await req(server.base, 'GET', `/api/rule-files/${traversal}`)).status).toBe(403)
            expect((await req(server.base, 'PUT', `/api/rule-files/${traversal}/content`, { body: { content: 'hacked' } })).status).toBe(403)
            expect((await req(server.base, 'PUT', `/api/rule-files/${traversal}/readonly`, { body: { readonly: true } })).status).toBe(403)
            expect((await req(server.base, 'PUT', `/api/rule-files/${traversal}`, { body: { enabled: false } })).status).toBe(403)
            expect((await req(server.base, 'DELETE', `/api/rule-files/${traversal}`)).status).toBe(403)
            expect((await req(server.base, 'PUT', '/api/rule-files/valid', { body: { newName: '../escaped' } })).status).toBe(403)
            expect((await req(server.base, 'GET', '/api/rule-files/%E0%A4%A/content')).status).toBe(400)
            expect(fs.readFileSync(path.join(tempDir, 'secret.txt'), 'utf8')).toBe('TOP_SECRET')
        })

        it('still serves valid rule files normally', async () => {
            const res = await req(server.base, 'GET', '/api/rule-files/valid/content')
            expect(res.status).toBe(200)
            expect(res.text).toContain('a.com 127.0.0.1:3000')
        })
    })

    describe('control-plane CSRF / Origin protection', () => {
        it('evaluates headers correctly in isAllowedControlPlaneRequest', () => {
            expect(isAllowedControlPlaneRequest({ host: '127.0.0.1:8989' }).allowed).toBe(true)
            expect(isAllowedControlPlaneRequest({ host: '127.0.0.1:8989', origin: 'http://127.0.0.1:8989', 'sec-fetch-site': 'same-origin' }).allowed).toBe(true)
            expect(isAllowedControlPlaneRequest({ host: '127.0.0.1:8989', 'sec-fetch-site': 'none' }).allowed).toBe(true)
            expect(isAllowedControlPlaneRequest({ host: '127.0.0.1:8989', origin: 'https://meddle.example.com' }, { publicUrl: 'https://meddle.example.com' }).allowed).toBe(true)
            expect(isAllowedControlPlaneRequest({ host: '127.0.0.1:8989', origin: 'https://evil.example' }).allowed).toBe(false)
            expect(isAllowedControlPlaneRequest({ host: '127.0.0.1:8989', origin: 'null' }).allowed).toBe(false)
            expect(isAllowedControlPlaneRequest({ host: '127.0.0.1:8989', 'sec-fetch-site': 'cross-site' }).allowed).toBe(false)
            expect(isAllowedControlPlaneRequest({ host: '127.0.0.1:8989', 'sec-fetch-site': 'same-site' }).allowed).toBe(false)
        })

        it('blocks cross-site browser requests to /api/* while allowing same-origin and headerless CLI calls', async () => {
            expect((await req(server.base, 'GET', '/api/plugins')).status).toBe(200)
            expect((await req(server.base, 'GET', '/api/plugins', { headers: { Origin: `http://${server.host}`, 'Sec-Fetch-Site': 'same-origin' } })).status).toBe(200)
            const crossOrigin = await req(server.base, 'GET', '/api/plugins', { headers: { Origin: 'https://evil.example' } })
            expect(crossOrigin.status).toBe(403)
            expect(crossOrigin.json.code).toBe('CROSS_ORIGIN_FORBIDDEN')
            expect((await req(server.base, 'GET', '/api/plugins', { headers: { Origin: 'null' } })).status).toBe(403)
            expect((await req(server.base, 'GET', '/api/plugins', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403)
            expect((await req(server.base, 'GET', '/api/plugins', { headers: { 'Sec-Fetch-Site': 'same-site' } })).status).toBe(403)
        })
    })

    describe('plugin start / stop endpoints', () => {
        it('stops and starts an existing plugin and returns 404 for unknown IDs', async () => {
            const stopped = await req(server.base, 'POST', '/api/plugins/local.demo/stop')
            expect(stopped.status).toBe(200)
            expect(stopped.json).toMatchObject({ status: 'success', pluginId: 'local.demo', state: 'disabled' })
            expect(ctx.pluginManager.getState('local.demo')).toBe('disabled')

            const started = await req(server.base, 'POST', '/api/plugins/local.demo/start')
            expect(started.status).toBe(200)
            expect(started.json).toMatchObject({ status: 'success', pluginId: 'local.demo', state: 'running' })
            expect(ctx.pluginManager.getState('local.demo')).toBe('running')

            expect((await req(server.base, 'POST', '/api/plugins/missing/start')).status).toBe(404)
            expect((await req(server.base, 'POST', '/api/plugins/missing/stop')).status).toBe(404)
        })
    })
})
