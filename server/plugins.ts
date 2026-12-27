import { Application, Request, Response } from 'express'
import * as fs from 'fs'
import * as path from 'path'
import { ServerContext } from './index'
import { resolveServerAiConfig } from './ai-secrets'
import { getPluginSource } from '../core/plugin-source'

type TestPlugin = {
    manifest: {
        id: string
        name: string
        hooks?: string[]
        priority?: number
    }
    [key: string]: unknown
}

export interface PluginSummary {
    id: string
    name: string
    version: string
}

export async function reloadPlugins(ctx: ServerContext): Promise<{
    status: string
    message: string
    count: number
    plugins: PluginSummary[]
}> {
    const plugins = await ctx.reloadCustomPlugins()
    const summaries = plugins.map((p: unknown) => {
        const plugin = p as { manifest: { id: string; name: string; version: string } }
        return {
            id: plugin.manifest.id,
            name: plugin.manifest.name,
            version: plugin.manifest.version,
        }
    })
    return {
        status: 'success',
        message: `已重新加载 ${summaries.length} 个自定义插件`,
        count: summaries.length,
        plugins: summaries,
    }
}

export function setPluginEnabled(ctx: ServerContext, pluginId: string, enabled: boolean): {
    status: string
    pluginId: string
    state: string
} {
    const allPlugins = ctx.pluginManager.getAll()
    const target = allPlugins.find(p => p.manifest.id === pluginId)
    if (!target) {
        throw new Error('插件不存在')
    }

    const newState = enabled ? 'running' : 'disabled'
    ctx.pluginManager.setState(pluginId, newState)

    try {
        let settings: Record<string, unknown> = {}
        if (fs.existsSync(ctx.settingsPath)) {
            settings = JSON.parse(fs.readFileSync(ctx.settingsPath, 'utf8'))
        }
        const disabledPlugins: string[] = Array.isArray(settings.disabledPlugins)
            ? settings.disabledPlugins as string[]
            : []
        if (enabled) {
            settings.disabledPlugins = disabledPlugins.filter(id => id !== pluginId)
        } else {
            if (!disabledPlugins.includes(pluginId)) {
                disabledPlugins.push(pluginId)
            }
            settings.disabledPlugins = disabledPlugins
        }
        fs.writeFileSync(ctx.settingsPath, JSON.stringify(settings, null, 2), 'utf8')
    } catch (e) {
        console.error('保存插件状态失败:', e)
    }

    return {
        status: 'success',
        pluginId,
        state: newState,
    }
}

export function sortPluginsByHookOrder(plugins: TestPlugin[]): TestPlugin[] {
    return [...plugins].sort((a, b) => {
        const priorityA = typeof a.manifest.priority === 'number' ? a.manifest.priority : 100
        const priorityB = typeof b.manifest.priority === 'number' ? b.manifest.priority : 100
        if (priorityA !== priorityB) return priorityA - priorityB
        return a.manifest.id.localeCompare(b.manifest.id)
    })
}

export function selectTestPluginsForHook(
    allPlugins: TestPlugin[],
    hookName: string,
    targetPluginId: string,
    includeBuiltinFlow: boolean,
): TestPlugin[] {
    const allowedIds = new Set<string>([targetPluginId])
    if (includeBuiltinFlow) {
        allowedIds.add('builtin.mock')
        allowedIds.add('builtin.router')
    }

    return sortPluginsByHookOrder(
        allPlugins.filter((plugin) =>
            allowedIds.has(plugin.manifest.id) &&
            Array.isArray(plugin.manifest.hooks) &&
            plugin.manifest.hooks.includes(hookName),
        ),
    )
}

/** Decode a route param safely; returns null on malformed percent-encoding. */
function safeDecodeParam(raw: string): string | null {
    try {
        return decodeURIComponent(raw)
    } catch {
        return null
    }
}

/**
 * Resolve a custom plugin filename strictly inside `pluginsDir`.
 * Rejects path traversal, separators, null bytes, dot names, and non-.js/.ts files.
 */
export function resolveSafePluginPath(pluginsDir: string, rawFilename: unknown): string | null {
    if (typeof rawFilename !== 'string') return null
    const filename = rawFilename.trim()
    if (!filename) return null
    if (filename.includes('\0') || filename.includes('/') || filename.includes('\\')) return null
    if (filename === '.' || filename === '..') return null
    if (path.basename(filename) !== filename) return null
    const ext = path.extname(filename).toLowerCase()
    if (ext !== '.js' && ext !== '.ts') return null

    const root = path.resolve(pluginsDir)
    const resolved = path.resolve(root, filename)
    const rel = path.relative(root, resolved)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) {
        return null
    }
    return resolved
}

export function registerPluginsRoutes(app: Application, ctx: ServerContext): void {
    const meddleDir = ctx.meddleDir

    // API: 生成插件代码（流式）
    app.post('/api/plugins/generate-stream', async (req: Request, res: Response) => {
        try {
            const data = req.body
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { generatePluginStream, cleanAIResponse } = require('../core/plugin-generator')

            // 设置 SSE 响应头
            res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive',
            })

            // 发送初始事件
            res.write('event: start\n')
            res.write('data: {"status":"generating"}\n\n')

            let accumulatedCode = ''

            // 生成插件，实时发送chunk
            const result = await generatePluginStream(
                data.requirement,
                resolveServerAiConfig(data.aiConfig, ctx.settingsPath),
                (chunk: string) => {
                    accumulatedCode += chunk
                    res.write('event: chunk\n')
                    res.write(`data: ${JSON.stringify({ chunk, accumulated: cleanAIResponse(accumulatedCode) })}\n\n`)
                }
            )

            // 发送完成事件
            res.write('event: complete\n')
            res.write(`data: ${JSON.stringify({ status: 'success', plugin: result })}\n\n`)
            res.end()
        } catch (error) {
            res.write('event: error\n')
            res.write(`data: ${JSON.stringify({ error: (error as Error).message })}\n\n`)
            res.end()
        }
    })

    // API: 生成插件代码（非流式，向后兼容）
    app.post('/api/plugins/generate', async (req: Request, res: Response) => {
        res.setHeader('Content-Type', 'application/json')
        try {
            const data = req.body
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { generatePlugin } = require('../core/plugin-generator')
            const result = await generatePlugin(data.requirement, resolveServerAiConfig(data.aiConfig, ctx.settingsPath))
            res.write(JSON.stringify({ status: 'success', plugin: result }))
        } catch (error) {
            res.statusCode = 500
            res.write(JSON.stringify({ error: (error as Error).message }))
        }
        res.end()
    })

    // API: 保存插件到配置目录
    app.post('/api/plugins/save', (req: Request, res: Response) => {
        res.setHeader('Content-Type', 'application/json')
        try {
            const data = req.body
            if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.filename !== 'string' || typeof data.code !== 'string') {
                res.statusCode = 400
                res.write(JSON.stringify({ error: '缺少有效的 filename 或 code 字段' }))
                res.end()
                return
            }

            const pluginsDir = path.resolve(meddleDir, 'plugins')
            const filePath = resolveSafePluginPath(pluginsDir, data.filename)
            if (!filePath) {
                res.statusCode = 403
                res.write(JSON.stringify({ error: '非法的文件路径' }))
                res.end()
                return
            }

            // 创建 plugins 目录
            if (!fs.existsSync(pluginsDir)) {
                fs.mkdirSync(pluginsDir, { recursive: true })
            }

            fs.writeFileSync(filePath, data.code, 'utf8')

            console.log(`已保存插件: ${path.basename(filePath)}`)

            res.write(JSON.stringify({
                status: 'success',
                message: '插件已保存',
                path: filePath
            }))
        } catch (error) {
            res.statusCode = 500
            res.write(JSON.stringify({ error: (error as Error).message }))
        }
        res.end()
    })

    // API: 列出自定义插件
    app.get('/api/plugins/custom', (_req: Request, res: Response) => {
        res.setHeader('Content-Type', 'application/json')
        try {
            const pluginsDir = path.resolve(meddleDir, 'plugins')

            if (!fs.existsSync(pluginsDir)) {
                res.write(JSON.stringify({ plugins: [] }))
                res.end()
                return
            }

            const files = fs.readdirSync(pluginsDir)
            const pluginInfo: Array<{ filename: string; path: string; modified: Date; pluginId?: string }> = []

            // 文件名 -> 实际加载的插件 id（插件 id 由 manifest 决定，不一定是 local.<文件名>）
            const loadedIdByFilename = new Map<string, string>()
            for (const plugin of ctx.pluginManager.getAll()) {
                const source = getPluginSource(plugin)
                if (source && source.kind === 'custom' && source.filename) {
                    loadedIdByFilename.set(source.filename, plugin.manifest.id)
                }
            }

            // 只列出.js文件
            const jsFiles = files.filter(f => f.endsWith('.js'))

            jsFiles.forEach(jsFile => {
                const jsPath = path.resolve(pluginsDir, jsFile)
                const jsStat = fs.statSync(jsPath)

                const pluginId = loadedIdByFilename.get(jsFile)
                pluginInfo.push({
                    filename: jsFile,
                    path: jsPath,
                    modified: jsStat.mtime,
                    ...(pluginId ? { pluginId } : {}),
                })
            })

            res.write(JSON.stringify({ plugins: pluginInfo }))
        } catch (error) {
            res.statusCode = 500
            res.write(JSON.stringify({ error: (error as Error).message }))
        }
        res.end()
    })

    // API: 读取插件源码
    app.get('/api/plugins/custom/:filename/code', (req: Request, res: Response) => {
        try {
            const filename = safeDecodeParam(req.params.filename as string)
            if (filename === null) {
                res.status(400).json({ error: '非法的文件名编码' })
                return
            }
            const pluginsDir = path.resolve(meddleDir, 'plugins')
            const filePath = resolveSafePluginPath(pluginsDir, filename)

            if (!filePath) {
                res.status(403).json({ error: '非法的文件路径' })
                return
            }

            if (!fs.existsSync(filePath)) {
                res.status(404).json({ error: '插件文件不存在' })
                return
            }

            const code = fs.readFileSync(filePath, 'utf8')
            res.json({ filename: path.basename(filePath), code })
        } catch (error) {
            res.status(500).json({ error: (error as Error).message })
        }
    })

    // API: 更新插件源码
    app.put('/api/plugins/custom/:filename/code', (req: Request, res: Response) => {
        try {
            const filename = safeDecodeParam(req.params.filename as string)
            if (filename === null) {
                res.status(400).json({ error: '非法的文件名编码' })
                return
            }
            const pluginsDir = path.resolve(meddleDir, 'plugins')
            const filePath = resolveSafePluginPath(pluginsDir, filename)

            if (!filePath) {
                res.status(403).json({ error: '非法的文件路径' })
                return
            }

            if (!fs.existsSync(filePath)) {
                res.status(404).json({ error: '插件文件不存在' })
                return
            }

            const { code } = req.body || {}
            if (typeof code !== 'string') {
                res.status(400).json({ error: '缺少 code 字段' })
                return
            }

            fs.writeFileSync(filePath, code, 'utf8')
            console.log(`已更新插件代码: ${path.basename(filePath)}`)
            res.json({ status: 'success', message: '插件代码已保存' })
        } catch (error) {
            res.status(500).json({ error: (error as Error).message })
        }
    })

    // API: 删除自定义插件
    app.delete('/api/plugins/custom/:filename', (req: Request, res: Response) => {
        res.setHeader('Content-Type', 'application/json')
        try {
            const filename = safeDecodeParam(req.params.filename as string)
            if (filename === null) {
                res.statusCode = 400
                res.write(JSON.stringify({ error: '非法的文件名编码' }))
                res.end()
                return
            }
            const pluginsDir = path.resolve(meddleDir, 'plugins')
            const filePath = resolveSafePluginPath(pluginsDir, filename)

            // 安全检查：确保文件在 plugins 目录内
            if (!filePath) {
                res.statusCode = 403
                res.write(JSON.stringify({ error: '非法的文件路径' }))
                res.end()
                return
            }

            if (fs.existsSync(filePath)) {
                fs.unlinkSync(filePath)

                // 同时删除编译后的.js文件
                if (filePath.toLowerCase().endsWith('.ts')) {
                    const jsPath = filePath.replace(/\.ts$/i, '.js')
                    if (fs.existsSync(jsPath)) {
                        fs.unlinkSync(jsPath)
                    }
                }

                res.write(JSON.stringify({
                    status: 'success',
                    message: '插件已删除'
                }))
            } else {
                res.statusCode = 404
                res.write(JSON.stringify({ error: '插件文件不存在' }))
            }
        } catch (error) {
            res.statusCode = 500
            res.write(JSON.stringify({ error: (error as Error).message }))
        }
        res.end()
    })

    // API: 从内存卸载自定义插件（不删除文件；用于文件已删除但插件仍加载的情况）
    app.post('/api/plugins/custom/loaded/:id/unload', async (req: Request, res: Response) => {
        try {
            const pluginId = String(req.params.id || '')
            const target = ctx.pluginManager.getAll().find((plugin) => plugin.manifest.id === pluginId)
            if (!target) {
                res.status(404).json({ error: '插件未加载' })
                return
            }
            const source = getPluginSource(target)
            if (!source || source.kind !== 'custom') {
                res.status(400).json({ error: '只能卸载自定义插件' })
                return
            }
            if (typeof ctx.unloadCustomPlugin !== 'function') {
                res.status(501).json({ error: '当前运行时不支持卸载插件' })
                return
            }
            const unloaded = await ctx.unloadCustomPlugin(pluginId)
            if (!unloaded) {
                res.status(404).json({ error: '插件未加载' })
                return
            }
            res.json({ status: 'success', pluginId, message: '插件已卸载' })
        } catch (error) {
            res.status(500).json({ error: (error as Error).message })
        }
    })

    // API: 热加载自定义插件
    app.post('/api/plugins/reload', async (_req: Request, res: Response) => {
        res.setHeader('Content-Type', 'application/json')
        try {
            res.write(JSON.stringify(await reloadPlugins(ctx)))
        } catch (error) {
            res.statusCode = 500
            res.write(JSON.stringify({ error: (error as Error).message }))
        }
        res.end()
    })

    // API: AI自动修复插件
    app.post('/api/plugins/fix', async (req: Request, res: Response) => {
        res.setHeader('Content-Type', 'application/json')
        try {
            const data = req.body
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { fixPluginWithAI } = require('../core/plugin-generator')
            const fixedCode = await fixPluginWithAI(
                data.originalCode,
                data.testError,
                data.requirement,
                resolveServerAiConfig(data.aiConfig, ctx.settingsPath)
            )
            res.write(JSON.stringify({ status: 'success', fixedCode }))
        } catch (error) {
            res.statusCode = 500
            res.write(JSON.stringify({ error: (error as Error).message }))
        }
        res.end()
    })

    // API: AI自动修复插件（流式）
    app.post('/api/plugins/fix-stream', async (req: Request, res: Response) => {
        try {
            const data = req.body
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { fixPluginWithAIStream, cleanAIResponse } = require('../core/plugin-generator')

            res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive',
            })

            res.write('event: start\n')
            res.write('data: {"status":"generating"}\n\n')

            let accumulatedCode = ''
            const fixedCode = await fixPluginWithAIStream(
                data.originalCode,
                data.testError,
                data.requirement,
                resolveServerAiConfig(data.aiConfig, ctx.settingsPath),
                (chunk: string) => {
                    accumulatedCode += chunk
                    res.write('event: chunk\n')
                    res.write(`data: ${JSON.stringify({ chunk, accumulated: cleanAIResponse(accumulatedCode) })}\n\n`)
                }
            )

            res.write('event: complete\n')
            res.write(`data: ${JSON.stringify({ status: 'success', fixedCode })}\n\n`)
            res.end()
        } catch (error) {
            res.write('event: error\n')
            res.write(`data: ${JSON.stringify({ error: (error as Error).message })}\n\n`)
            res.end()
        }
    })

    app.post('/api/plugins/revise-stream', async (req: Request, res: Response) => {
        try {
            const data = req.body
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { revisePluginWithAIStream, cleanAIResponse } = require('../core/plugin-generator')

            res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive',
            })

            res.write('event: start\n')
            res.write('data: {"status":"generating"}\n\n')

            let accumulatedCode = ''
            const revisedCode = await revisePluginWithAIStream(
                data.originalCode,
                data.instruction,
                data.requirement,
                resolveServerAiConfig(data.aiConfig, ctx.settingsPath),
                (chunk: string) => {
                    accumulatedCode += chunk
                    res.write('event: chunk\n')
                    res.write(`data: ${JSON.stringify({ chunk, accumulated: cleanAIResponse(accumulatedCode) })}\n\n`)
                }
            )

            res.write('event: complete\n')
            res.write(`data: ${JSON.stringify({ status: 'success', revisedCode })}\n\n`)
            res.end()
        } catch (error) {
            res.write('event: error\n')
            res.write(`data: ${JSON.stringify({ error: (error as Error).message })}\n\n`)
            res.end()
        }
    })

    // API: 测试插件功能（真实请求模式）
    app.post('/api/plugins/test', async (req: Request, res: Response) => {
        res.setHeader('Content-Type', 'application/json')
        try {
            const data = req.body
            const pluginId = data.pluginId
            const url = data.url || 'http://example.com/test'
            const method = (data.method || 'GET').toUpperCase()
            const integrated = data.integrated !== false

            const allPlugins = ctx.pluginManager.getAll() as TestPlugin[]
            const targetPlugin = allPlugins.find(p => p.manifest.id === pluginId)

            if (!targetPlugin) {
                res.status(404).json({ error: '插件不存在' })
                return
            }

            const testLogs: Array<{ level: string; message: string; timestamp: number }> = []
            const testLogger = {
                debug: (...args: unknown[]) => testLogs.push({ level: 'debug', message: args.join(' '), timestamp: Date.now() }),
                log: (...args: unknown[]) => testLogs.push({ level: 'log', message: args.join(' '), timestamp: Date.now() }),
                info: (...args: unknown[]) => testLogs.push({ level: 'info', message: args.join(' '), timestamp: Date.now() }),
                warn: (...args: unknown[]) => testLogs.push({ level: 'warn', message: args.join(' '), timestamp: Date.now() }),
                error: (...args: unknown[]) => testLogs.push({ level: 'error', message: args.join(' '), timestamp: Date.now() }),
            }

            const hooks = targetPlugin.manifest.hooks || []
            const hookResults: Record<string, unknown> = {}

            // integrated=true：尽量贴近真实代理前半段（直出 Mock / 内置 Mock / Router 的先后）
            const source = url
            const legacyTarget = integrated && typeof ctx.resolveTargetUrlForTest === 'function'
                ? ctx.resolveTargetUrlForTest(source)
                : source
            const usePipelineFlow = integrated && typeof ctx.canUsePipelineExecuteForTest === 'function'
                ? ctx.canUsePipelineExecuteForTest(source)
                : false
            let currentTarget = usePipelineFlow ? source : legacyTarget

            const requestMutable = {
                method,
                url: source,
                headers: { 'user-agent': 'meddle-test/1.0', ...(data.headers || {}) } as Record<string, string>,
                body: data.body || '',
            }
            const initialRequestSnapshot = { headers: { ...requestMutable.headers }, body: requestMutable.body }
            let shortCircuited = false
            let shortCircuitResponse: Record<string, unknown> | null = null
            let realResponse: { statusCode: number; headers: Record<string, string>; body: string } | null = null
            let fetchError: string | null = null
            let fetchDuration = 0
            let usedMock = false
            const requestMeta: Record<string, unknown> = { _test: true, _pluginRequestStartAt: Date.now() }

            // --- Phase 0: 与真实代理一致，先处理“直出 Mock”路径 ---
            if (integrated) {
                const mockRule = typeof ctx.matchMockRuleForTest === 'function'
                    ? ctx.matchMockRuleForTest(source, method)
                    : null
                if (mockRule && typeof ctx.shouldUseMockForTest === 'function' && ctx.shouldUseMockForTest(source, mockRule) && typeof ctx.buildMockResponseForTest === 'function') {
                    const mockRes = ctx.buildMockResponseForTest(mockRule)
                    currentTarget = source
                    realResponse = { statusCode: mockRes.statusCode, headers: mockRes.headers, body: mockRes.body }
                    fetchDuration = 0
                    usedMock = true
                }
            }

            // --- Phase 1: onRequestStart / onBeforeProxy ---
            if (!realResponse) {
                for (const hookName of ['onRequestStart', 'onBeforeProxy']) {
                    const orderedPlugins = selectTestPluginsForHook(allPlugins, hookName, pluginId, integrated && usePipelineFlow)
                    if (orderedPlugins.length === 0) continue

                    const hookStartTarget = currentTarget
                    const hookCtx: Record<string, unknown> = {
                        log: testLogger,
                        request: requestMutable,
                        target: currentTarget,
                        meta: requestMeta,
                        shortCircuited,
                        shortCircuitResponse,
                        setTarget: (t: string) => { hookCtx.target = t; currentTarget = t },
                        respond: (r: unknown) => {
                            hookCtx.shortCircuited = true
                            hookCtx.shortCircuitResponse = r
                            shortCircuited = true
                            shortCircuitResponse = r as Record<string, unknown>
                        },
                    }

                    for (const plugin of orderedPlugins) {
                        const hookFn = plugin[hookName]
                        if (typeof hookFn !== 'function') continue

                        const t0 = Date.now()
                        try {
                            await (hookFn as (c: unknown) => Promise<void>).call(plugin, hookCtx)
                            if (plugin.manifest.id === pluginId) {
                                hookResults[hookName] = {
                                    status: 'success',
                                    duration: Date.now() - t0,
                                    targetChanged: currentTarget !== hookStartTarget ? currentTarget : null,
                                    shortCircuited,
                                }
                            }
                        } catch (e) {
                            if (plugin.manifest.id === pluginId) {
                                hookResults[hookName] = {
                                    status: 'error',
                                    duration: Date.now() - t0,
                                    error: (e as Error).message,
                                    stack: (e as Error).stack,
                                }
                            }
                        }
                    }
                }
            }

            const modifiedRequestSnapshot = { headers: { ...requestMutable.headers }, body: requestMutable.body }
            const requestHeadersChanged = JSON.stringify(initialRequestSnapshot.headers) !== JSON.stringify(modifiedRequestSnapshot.headers)
            const requestBodyChanged = initialRequestSnapshot.body !== modifiedRequestSnapshot.body

            // --- Phase 1.5: onAfterRequest (请求处理阶段完成，即将发送) ---
            if (!shortCircuited && hooks.includes('onAfterRequest')) {
                const hookFn = (targetPlugin as Record<string, unknown>).onAfterRequest
                if (typeof hookFn === 'function') {
                    const hookCtx = {
                        log: testLogger,
                        request: requestMutable,
                        target: currentTarget,
                        meta: { _test: true, _pluginRequestStartAt: Date.now() },
                        requestSentAt: Date.now(),
                    }
                    const t0 = Date.now()
                    try {
                        await (hookFn as (c: unknown) => Promise<void>).call(targetPlugin, hookCtx)
                        hookResults['onAfterRequest'] = { status: 'success', duration: Date.now() - t0 }
                    } catch (e) {
                        hookResults['onAfterRequest'] = { status: 'error', duration: Date.now() - t0, error: (e as Error).message, stack: (e as Error).stack }
                    }
                }
            }

            // --- Phase 2: 发起真实 HTTP 请求 ---
            if (!shortCircuited) {
                if (!realResponse) {
                    const http = require('http') as typeof import('http')
                    const https = require('https') as typeof import('https')
                    const parsed = new URL(currentTarget)
                const transport = parsed.protocol === 'https:' ? https : http

                const fetchStart = Date.now()
                try {
                    realResponse = await new Promise<{ statusCode: number; headers: Record<string, string>; body: string }>((resolve, reject) => {
                        const reqOpts = {
                            hostname: parsed.hostname,
                            port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
                            path: parsed.pathname + parsed.search,
                            method: requestMutable.method,
                            headers: requestMutable.headers,
                            timeout: 15000,
                            rejectUnauthorized: false,
                        }
                        const outReq = (transport as typeof https).request(reqOpts, (inRes) => {
                            const chunks: Buffer[] = []
                            inRes.on('data', (c: Buffer) => chunks.push(c))
                            inRes.on('end', () => {
                                const bodyBuf = Buffer.concat(chunks)
                                const hdrs: Record<string, string> = {}
                                for (const [k, v] of Object.entries(inRes.headers)) {
                                    if (v) hdrs[k] = Array.isArray(v) ? v.join(', ') : v
                                }
                                resolve({
                                    statusCode: inRes.statusCode || 0,
                                    headers: hdrs,
                                    body: bodyBuf.toString('utf-8'),
                                })
                            })
                        })
                        outReq.on('error', reject)
                        outReq.on('timeout', () => { outReq.destroy(); reject(new Error('请求超时 (15s)')) })
                        if (requestMutable.body) outReq.write(requestMutable.body)
                        outReq.end()
                    })
                } catch (e) {
                    fetchError = (e as Error).message
                }
                fetchDuration = Date.now() - fetchStart
                }
            }

            // --- Phase 3: onBeforeResponse / onAfterResponse（用真实响应） ---
            let modifiedResponse: Record<string, unknown> | null = null
            const originalBody = realResponse?.body || ''

            if (realResponse && !shortCircuited) {
                const responseCopy = {
                    statusCode: realResponse.statusCode,
                    headers: { ...realResponse.headers },
                    body: realResponse.body,
                }

                for (const hookName of ['onBeforeResponse', 'onAfterResponse']) {
                    if (!hooks.includes(hookName)) continue
                    const hookFn = (targetPlugin as Record<string, unknown>)[hookName]
                    if (typeof hookFn !== 'function') continue

                    const hookCtx = {
                        log: testLogger,
                        request: requestMutable,
                        target: currentTarget,
                        meta: { _test: true, _pluginRequestStartAt: Date.now() },
                        response: responseCopy,
                    }
                    const t0 = Date.now()
                    try {
                        await (hookFn as (c: unknown) => Promise<void>).call(targetPlugin, hookCtx)
                        hookResults[hookName] = { status: 'success', duration: Date.now() - t0 }
                    } catch (e) {
                        hookResults[hookName] = { status: 'error', duration: Date.now() - t0, error: (e as Error).message, stack: (e as Error).stack }
                    }
                }
                modifiedResponse = responseCopy
            }

            // --- Phase 4: 构造返回结果 ---
            const bodyChanged = modifiedResponse && (modifiedResponse.body !== originalBody)
            const truncate = (s: string, max: number) => s.length > max ? s.slice(0, max) + `\n...(已截断，共 ${s.length} 字符)` : s
            const headersEqual = (a: Record<string, string>, b: Record<string, string>) =>
                JSON.stringify(a) === JSON.stringify(b)
            const responseHeadersChanged = !!(realResponse && modifiedResponse && !headersEqual(realResponse.headers, modifiedResponse.headers as Record<string, string>))
            const DIFF_PREVIEW_LEN = 2500

            // 写入代理日志，便于在「日志」页查看此次测试请求
            if (typeof ctx.appendProxyRecordFromPluginTest === 'function' && !fetchError) {
                const logData = {
                    method,
                    source,
                    target: usedMock ? `[MOCK] ${currentTarget}` : currentTarget,
                    time: new Date().toLocaleTimeString(),
                    statusCode: realResponse?.statusCode,
                    duration: fetchDuration,
                    _fromPluginTest: true,
                }
                const detail = realResponse
                    ? {
                        requestHeaders: requestMutable.headers,
                        requestBody: requestMutable.body || '',
                        responseHeaders: realResponse.headers,
                        responseBody: truncate(originalBody, 5000),
                        statusCode: realResponse.statusCode,
                        method,
                        url: source,
                    }
                    : undefined
                ctx.appendProxyRecordFromPluginTest(logData, detail)
            }

            res.json({
                status: 'success',
                results: {
                    pluginId,
                    pluginName: targetPlugin.manifest.name,
                    hooks,
                    logs: testLogs,
                    hookResults,
                    realRequest: {
                        method,
                        url: currentTarget,
                        fetchDuration,
                        fetchError,
                        usedMock,
                        targetResolved: integrated && legacyTarget !== source,
                        testMode: integrated ? 'integrated' : 'standalone',
                    },
                    originalRequest: (requestHeadersChanged || requestBodyChanged) ? {
                        headers: initialRequestSnapshot.headers,
                        body: initialRequestSnapshot.body,
                    } : null,
                    modifiedRequest: (requestHeadersChanged || requestBodyChanged) ? {
                        headers: modifiedRequestSnapshot.headers,
                        body: modifiedRequestSnapshot.body,
                    } : null,
                    requestHeadersChanged,
                    requestBodyChanged,
                    originalResponse: realResponse ? {
                        statusCode: realResponse.statusCode,
                        headers: realResponse.headers,
                        bodyPreview: truncate(originalBody, 3000),
                        bodyLength: originalBody.length,
                        bodyForDiff: truncate(originalBody, DIFF_PREVIEW_LEN),
                    } : null,
                    modifiedResponse: modifiedResponse ? (() => {
                        const h = modifiedResponse.headers as Record<string, unknown>
                        const headersNormalized = h ? Object.fromEntries(Object.entries(h).map(([k, v]) => [k, v != null ? String(v) : ''])) : {}
                        return {
                            statusCode: modifiedResponse.statusCode,
                            headers: headersNormalized,
                            bodyPreview: truncate(String(modifiedResponse.body || ''), 3000),
                            bodyLength: String(modifiedResponse.body || '').length,
                            bodyChanged,
                            bodyForDiff: truncate(String(modifiedResponse.body || ''), DIFF_PREVIEW_LEN),
                        }
                    })() : null,
                    responseHeadersChanged,
                    shortCircuited,
                    shortCircuitResponse: shortCircuitResponse ? {
                        statusCode: (shortCircuitResponse as Record<string, unknown>).statusCode,
                        body: truncate(String((shortCircuitResponse as Record<string, unknown>).body || ''), 2000),
                    } : null,
                },
            })
        } catch (error) {
            res.status(500).json({ error: (error as Error).message })
        }
    })

    // API: 启用/禁用单个插件
    app.put('/api/plugins/:id/toggle', (req: Request, res: Response) => {
        const pluginId = String(req.params.id)
        const { enabled } = req.body || {}

        try {
            res.json(setPluginEnabled(ctx, pluginId, Boolean(enabled)))
        } catch (error) {
            if ((error as Error).message === '插件不存在') {
                res.status(404).json({ error: '插件不存在' })
                return
            }
            res.status(500).json({ error: (error as Error).message })
        }
    })

    // API: 启动单个插件
    app.post('/api/plugins/:id/start', (req: Request, res: Response) => {
        const pluginId = String(req.params.id)
        try {
            res.json(setPluginEnabled(ctx, pluginId, true))
        } catch (error) {
            if ((error as Error).message === '插件不存在') {
                res.status(404).json({ error: '插件不存在' })
                return
            }
            res.status(500).json({ error: (error as Error).message })
        }
    })

    // API: 停止单个插件
    app.post('/api/plugins/:id/stop', (req: Request, res: Response) => {
        const pluginId = String(req.params.id)
        try {
            res.json(setPluginEnabled(ctx, pluginId, false))
        } catch (error) {
            if ((error as Error).message === '插件不存在') {
                res.status(404).json({ error: '插件不存在' })
                return
            }
            res.status(500).json({ error: (error as Error).message })
        }
    })

    // API: 获取所有插件列表
    app.get('/api/plugins', (_req: Request, res: Response) => {
        res.setHeader('Content-Type', 'application/json')
        const pluginStats = ctx.hookDispatcher.getPluginStats ? ctx.hookDispatcher.getPluginStats() : {}
        const plugins = ctx.pluginManager.getAll().map((plugin) => {
            const source = getPluginSource(plugin)
            return {
                id: plugin.manifest.id,
                name: plugin.manifest.name,
                version: plugin.manifest.version,
                hooks: plugin.manifest.hooks,
                permissions: plugin.manifest.permissions,
                priority: plugin.manifest.priority,
                state: ctx.pluginManager.getState(plugin.manifest.id),
                stats: pluginStats[plugin.manifest.id] || null,
                ...(source ? { source: source.kind } : {}),
                ...(source && source.filename ? { filename: source.filename } : {}),
            }
        })
        res.write(JSON.stringify({
            mode: ctx.requestPipeline.mode,
            total: plugins.length,
            plugins,
        }))
        res.end()
    })

    // API: Logger 插件信息
    app.get('/api/plugins/logger', (_req: Request, res: Response) => {
        res.setHeader('Content-Type', 'application/json')
        const pluginStats = ctx.hookDispatcher.getPluginStats ? ctx.hookDispatcher.getPluginStats() : {}
        res.write(JSON.stringify({
            pluginId: 'builtin.logger',
            mode: ctx.requestPipeline.mode,
            stats: pluginStats['builtin.logger'] || null,
            summary: typeof ctx.builtinLoggerPlugin.getSummary === 'function'
                ? ctx.builtinLoggerPlugin.getSummary()
                : null,
            recent: typeof ctx.builtinLoggerPlugin.getRecentEntries === 'function'
                ? ctx.builtinLoggerPlugin.getRecentEntries()
                : [],
        }))
        res.end()
    })

    // API: Mock 插件信息
    app.get('/api/plugins/mock', (_req: Request, res: Response) => {
        res.setHeader('Content-Type', 'application/json')
        const pluginStats = ctx.hookDispatcher.getPluginStats ? ctx.hookDispatcher.getPluginStats() : {}
        const ENABLE_BUILTIN_MOCK_PLUGIN = true // This should come from REFACTOR_CONFIG
        res.write(JSON.stringify({
            pluginId: 'builtin.mock',
            enabled: ENABLE_BUILTIN_MOCK_PLUGIN,
            mode: ctx.requestPipeline.mode,
            stats: pluginStats['builtin.mock'] || null,
            takeoverRule: 'only inline mock in on mode and host-gated',
            allowlist: [], // Should come from context
        }))
        res.end()
    })

    // API: 插件健康检查
    app.get('/api/plugins/health', (_req: Request, res: Response) => {
        res.setHeader('Content-Type', 'application/json')
        const pluginStats = ctx.hookDispatcher.getPluginStats ? ctx.hookDispatcher.getPluginStats() : {}
        const pluginStates: Record<string, string> = {}
        const manifests = ctx.pluginManager.getAll().map((plugin) => {
            pluginStates[plugin.manifest.id] = ctx.pluginManager.getState(plugin.manifest.id)
            return plugin.manifest
        })
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { buildPluginHealth } = require('../core/plugin-health')
        const health = buildPluginHealth({
            plugins: manifests,
            pluginStates,
            pluginStats,
        })
        res.write(JSON.stringify({
            mode: ctx.requestPipeline.mode,
            ...health,
            permissionAudit: ctx.hookDispatcher.getPermissionAuditSummary
                ? ctx.hookDispatcher.getPermissionAuditSummary()
                : null,
        }))
        res.end()
    })
}
