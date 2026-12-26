import * as fs from 'fs'
import * as http from 'http'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ServerContext } from '../server/index'
import { createApp } from '../dist/server/index'
import {
    MASKED_API_KEY_PREFIX,
    isMaskedApiKey,
    maskApiKey,
    maskSettingsSecrets,
    resolveServerAiConfig,
    restoreMaskedSettingsSecrets,
} from '../dist/server/ai-secrets'
import { shouldRejectUnauthorizedUpstream } from '../dist/core/h2-pool'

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

function makeCtx(meddleDir: string): ServerContext {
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
        shadowCompareTracker: { reset: vi.fn(), getStats: () => ({ total: 0, diff: 0, diffRate: '0' }), record: () => false },
        onModeGate: { reset: vi.fn(), getStats: () => ({}), shouldAllow: () => true, setMode: vi.fn() },
        pluginManager: { getAll: () => [], getState: () => 'unknown', setState: vi.fn() },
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

describe('AI secret masking & completion proxy', () => {
    let tempDir: string
    let settingsPath: string

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meddle-ai-sec-'))
        settingsPath = path.join(tempDir, 'settings.json')
    })

    afterEach(() => {
        fs.rmSync(tempDir, { recursive: true, force: true })
    })

    it('masks and identifies API keys cleanly', () => {
        expect(maskApiKey('')).toBe('')
        expect(maskApiKey('short')).toBe(MASKED_API_KEY_PREFIX)
        expect(maskApiKey('sk-1234567890abcd')).toBe(`${MASKED_API_KEY_PREFIX}abcd`)
        expect(isMaskedApiKey(`${MASKED_API_KEY_PREFIX}abcd`)).toBe(true)
        expect(isMaskedApiKey('sk-real')).toBe(false)
        expect(maskApiKey(`${MASKED_API_KEY_PREFIX}abcd`)).toBe(`${MASKED_API_KEY_PREFIX}abcd`)
    })

    it('masks GET /api/settings and preserves unmasked keys across PATCH/POST updates', async () => {
        fs.writeFileSync(settingsPath, JSON.stringify({
            theme: 'light',
            aiConfig: {
                enabled: true,
                provider: 'openai',
                apiKey: 'sk-top-secret-9999',
                baseUrl: 'http://127.0.0.1/v1',
                model: 'gpt-4o',
                activeModelId: 'm1',
                models: [
                    { id: 'm1', name: 'Primary', provider: 'openai', apiKey: 'sk-model-secret-1111', baseUrl: 'http://127.0.0.1/v1', model: 'gpt-4o' },
                ],
            },
        }, null, 2))

        const apiBase = await listen(createApp(makeCtx(tempDir)))

        const getRes = await fetch(`${apiBase}/api/settings`)
        const getData = await getRes.json()
        expect(getData.aiConfig.apiKey).toBe(`${MASKED_API_KEY_PREFIX}9999`)
        expect(getData.aiConfig.models[0].apiKey).toBe(`${MASKED_API_KEY_PREFIX}1111`)

        // Sending masked values back in PATCH must not overwrite real keys on disk
        const patchRes = await fetch(`${apiBase}/api/settings`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ theme: 'dark', aiConfig: getData.aiConfig }),
        })
        const patchData = await patchRes.json()
        expect(patchRes.status).toBe(200)
        expect(patchData.settings.aiConfig.apiKey).toBe(`${MASKED_API_KEY_PREFIX}9999`)
        const onDiskAfterPatch = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
        expect(onDiskAfterPatch.theme).toBe('dark')
        expect(onDiskAfterPatch.aiConfig.apiKey).toBe('sk-top-secret-9999')
        expect(onDiskAfterPatch.aiConfig.models[0].apiKey).toBe('sk-model-secret-1111')

        // Explicit new key overwrites; empty string clears
        const restored = restoreMaskedSettingsSecrets(
            { aiConfig: { apiKey: 'sk-new-key-2222', models: [{ id: 'm1', apiKey: '' }] } },
            onDiskAfterPatch,
        ) as any
        expect(restored.aiConfig.apiKey).toBe('sk-new-key-2222')
        expect(restored.aiConfig.models[0].apiKey).toBe('')

        expect(maskSettingsSecrets(onDiskAfterPatch).aiConfig.apiKey).toBe(`${MASKED_API_KEY_PREFIX}9999`)
    })

    it('resolves masked keys on disk and proxies POST /api/ai/complete for OpenAI and Anthropic', async () => {
        let seenAuth = ''
        let seenAnthropicKey = ''
        const aiBase = await listen((req, res) => {
            seenAuth = String(req.headers['authorization'] || '')
            seenAnthropicKey = String(req.headers['x-api-key'] || '')
            res.writeHead(200, { 'Content-Type': 'application/json' })
            if (req.url === '/openai') {
                res.end(JSON.stringify({ choices: [{ message: { content: 'openai-ok' } }] }))
            } else {
                res.end(JSON.stringify({ content: [{ text: 'anthropic-ok' }] }))
            }
        })

        fs.writeFileSync(settingsPath, JSON.stringify({
            aiConfig: {
                enabled: true,
                provider: 'openai',
                apiKey: 'sk-top-secret-9999',
                baseUrl: `${aiBase}/openai`,
                model: 'gpt-4o',
                models: [
                    { id: 'm-anth', name: 'Claude', provider: 'anthropic', apiKey: 'sk-ant-secret-4321', baseUrl: `${aiBase}/anthropic`, model: 'claude-3' },
                ],
            },
        }, null, 2))

        expect(resolveServerAiConfig({ apiKey: `${MASKED_API_KEY_PREFIX}9999` }, settingsPath).apiKey).toBe('sk-top-secret-9999')
        expect(resolveServerAiConfig({ apiKey: 'sk-unsaved-direct' }, settingsPath).apiKey).toBe('sk-unsaved-direct')

        const apiBase = await listen(createApp(makeCtx(tempDir)))

        const openaiRes = await fetch(`${apiBase}/api/ai/complete`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                aiConfig: { provider: 'openai', apiKey: `${MASKED_API_KEY_PREFIX}9999`, baseUrl: `${aiBase}/openai`, model: 'gpt-4o' },
                userPrompt: 'ping',
            }),
        })
        expect(openaiRes.status).toBe(200)
        expect((await openaiRes.json()).content).toBe('openai-ok')
        expect(seenAuth).toBe('Bearer sk-top-secret-9999')

        const anthRes = await fetch(`${apiBase}/api/ai/complete`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                aiConfig: { id: 'm-anth', provider: 'anthropic', apiKey: `${MASKED_API_KEY_PREFIX}4321`, baseUrl: `${aiBase}/anthropic`, model: 'claude-3' },
                userPrompt: 'ping',
            }),
        })
        expect(anthRes.status).toBe(200)
        expect((await anthRes.json()).content).toBe('anthropic-ok')
        expect(seenAnthropicKey).toBe('sk-ant-secret-4321')

        const badRes = await fetch(`${apiBase}/api/ai/complete`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                aiConfig: { provider: 'invalid', apiKey: 'k', baseUrl: `${aiBase}/openai`, model: 'm' },
                userPrompt: 'ping',
            }),
        })
        expect(badRes.status).toBe(400)
    })

    it('defaults upstream TLS verification off and honors MEDDLE_UPSTREAM_REJECT_UNAUTHORIZED', () => {
        expect(shouldRejectUnauthorizedUpstream({})).toBe(false)
        expect(shouldRejectUnauthorizedUpstream({ MEDDLE_UPSTREAM_REJECT_UNAUTHORIZED: '0' })).toBe(false)
        expect(shouldRejectUnauthorizedUpstream({ MEDDLE_UPSTREAM_REJECT_UNAUTHORIZED: 'false' })).toBe(false)
        expect(shouldRejectUnauthorizedUpstream({ MEDDLE_UPSTREAM_REJECT_UNAUTHORIZED: '1' })).toBe(true)
        expect(shouldRejectUnauthorizedUpstream({ MEDDLE_UPSTREAM_REJECT_UNAUTHORIZED: 'true' })).toBe(true)
    })
})
