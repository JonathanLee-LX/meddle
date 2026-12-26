import * as crypto from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import { spawn, type ChildProcess } from 'child_process'
import { parseEprcWithExclusions } from '../helpers'
import { resolveMeddleHome } from './meddle-home'

interface SessionRecord {
    id: string
    label?: string
    port: number
    pid: number
    meddleHome: string
}

interface SessionsModule {
    getSession: (id: string) => SessionRecord | null
    listSessions: () => SessionRecord[]
    createSession: (record: SessionRecord) => void
    deleteSession: (id: string) => void
    isPidAlive: (pid: number) => boolean
    allocatePort: (registry: unknown) => number | null
    generateId: (name?: string) => string
    sessionDir: (id: string) => string
    readRegistry: () => unknown
}

interface SpawnProxyModule {
    buildProxySpawn: (opts: {
        baseEnv: NodeJS.ProcessEnv
        reentryArgv: string[]
        extraEnv: Record<string, string>
    }) => { args: string[]; options: { env?: NodeJS.ProcessEnv } }
    getReentryArgv: () => string[]
}

interface RuleFileEditModule {
    addRouteRule: (text: string, opts: { pattern: string; target: string; exclusions?: string[] }) => { content: string }
    updateRouteRule: (text: string, opts: { pattern: string; target?: string; exclusions?: string[] }) => { found: boolean; content: string }
    deleteRouteRule: (text: string, opts: { pattern: string }) => { found: boolean; content: string }
}

interface ApiErrorWithMeta extends Error {
    status?: number
    code?: string
    ruleFile?: string
}

interface RuleFileSummary {
    name: string
    enabled?: boolean
    readonly?: boolean
    ruleCount?: number
}

const DEFAULT_PROXY_BASE = 'http://127.0.0.1:9001'
const RULESET_READONLY = 'RULESET_READONLY'
const RULESET_READONLY_MESSAGE = '该规则集已设为只读，只能在 Meddle 界面中解锁'
const READONLY_NOTE = '只读规则集会被拒绝（错误码 RULESET_READONLY，只能在 Meddle 界面中解锁）。'

function readTextKeepBom(res: Response): Promise<string> {
    return res.arrayBuffer().then((buf) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(buf))
}

function apiError(res: Response, text: string): ApiErrorWithMeta {
    const err = new Error(text || res.statusText) as ApiErrorWithMeta
    err.status = res.status
    try {
        const data = JSON.parse(text) as unknown
        if (data && typeof data === 'object') {
            const record = data as Record<string, unknown>
            if (typeof record.code === 'string') err.code = record.code
            if (typeof record.ruleFile === 'string') err.ruleFile = record.ruleFile
        }
    } catch {
        // Non-JSON error body; keep plain message.
    }
    return err
}

function rulesetReadonlyResult(ruleFile?: string) {
    return {
        content: [{
            type: 'text' as const,
            text: JSON.stringify({
                error: { code: RULESET_READONLY, message: RULESET_READONLY_MESSAGE, ruleFile: ruleFile || null },
            }, null, 2),
        }],
        isError: true,
    }
}

function toolError(err: unknown, ruleFile?: string) {
    const typed = err as ApiErrorWithMeta | undefined
    if (typed && typed.code === RULESET_READONLY) {
        return rulesetReadonlyResult(typed.ruleFile || ruleFile)
    }
    return {
        content: [{
            type: 'text' as const,
            text: typed?.message || String(err),
        }],
        isError: true,
    }
}

export function startMcpServer(): void {
    // Use require() because tsconfig uses moduleResolution: "node" which does not honor package.json exports maps.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const z = require('zod/v3')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pkg = require(path.resolve(__dirname, '../../package.json')) as { version: string }
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const sessionsMod = require('../../bin/lib/sessions') as SessionsModule
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const spawnProxyMod = require('../../bin/lib/spawn-proxy') as SpawnProxyModule
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const ruleFileEditMod = require('../../bin/lib/rule-file-edit') as RuleFileEditModule

    const meddleDir = resolveMeddleHome()
    const mcpFile = path.join(meddleDir, 'mcp-proxy-url.json')

    let proxyProcess: ChildProcess | null = null
    let cachedProxyUrl: string | null = null

    function getProxyBaseUrl(): string {
        if (cachedProxyUrl) return cachedProxyUrl
        try {
            if (fs.existsSync(mcpFile)) {
                const data = JSON.parse(fs.readFileSync(mcpFile, 'utf8')) as { proxyUrl?: string }
                if (data.proxyUrl) return data.proxyUrl
            }
        } catch {
            // Fall back to default URL when probe file is missing or corrupt.
        }
        return DEFAULT_PROXY_BASE
    }

    function resolveSessionBaseUrl(sessionId?: string): string {
        if (!sessionId) return getProxyBaseUrl()
        const record = sessionsMod.getSession(sessionId)
        if (!record) throw new Error(`session not found: ${sessionId}`)
        return `http://127.0.0.1:${record.port}`
    }

    function proxyApiForSession(sessionId: string | undefined, method: string, pathname: string, body?: unknown): Promise<any> {
        const base = resolveSessionBaseUrl(sessionId)
        const url = base.replace(/\/$/, '') + pathname
        const opts: RequestInit = { method, headers: { 'Content-Type': 'application/json' } }
        if (body !== undefined) opts.body = typeof body === 'string' ? body : JSON.stringify(body)
        return fetch(url, opts).then((res) => {
            if (!res.ok) return res.text().then((t) => { throw apiError(res, t) })
            return res.headers.get('content-type')?.includes('application/json') ? res.json() : readTextKeepBom(res)
        })
    }

    function waitForProxyUrl(timeoutMs = 5000): Promise<string> {
        return new Promise((resolve, reject) => {
            const start = Date.now()
            const interval = 50
            const check = () => {
                try {
                    if (fs.existsSync(mcpFile)) {
                        const data = JSON.parse(fs.readFileSync(mcpFile, 'utf8')) as { proxyUrl?: string }
                        if (data.proxyUrl) {
                            resolve(data.proxyUrl)
                            return
                        }
                    }
                } catch {
                    // Retry until timeout.
                }
                if (Date.now() - start > timeoutMs) {
                    reject(new Error('等待代理启动超时'))
                    return
                }
                setTimeout(check, interval)
            }
            check()
        })
    }

    function waitForSessionReady(port: number, timeoutMs = 8000): Promise<void> {
        return new Promise((resolve, reject) => {
            const start = Date.now()
            const retry = () => {
                if (Date.now() - start > timeoutMs) {
                    reject(new Error(`session did not become ready on port ${port} within ${timeoutMs}ms`))
                    return
                }
                setTimeout(check, 100)
            }
            const check = () => {
                fetch(`http://127.0.0.1:${port}/api/mocks`, { method: 'GET', signal: AbortSignal.timeout(500) })
                    .then((r) => { if (r.ok) resolve(); else retry() })
                    .catch(() => retry())
            }
            check()
        })
    }

    const mcpServer = new McpServer({
        name: 'meddle',
        version: pkg.version,
    })

    mcpServer.registerTool('start_proxy', {
        description: '启动 meddle 代理服务器，返回代理地址。',
        inputSchema: {},
    }, async () => {
        if (proxyProcess && proxyProcess.exitCode === null) {
            return {
                content: [{ type: 'text', text: `代理已在运行: ${cachedProxyUrl}` }],
            }
        }
        proxyProcess = null
        cachedProxyUrl = null
        const { args, options } = spawnProxyMod.buildProxySpawn({
            baseEnv: process.env,
            reentryArgv: spawnProxyMod.getReentryArgv(),
            extraEnv: { MEDDLE_MCP: '1', DEBUG: process.env.DEBUG || '' },
        })
        const child = spawn(process.execPath, args, {
            ...options,
            stdio: ['ignore', 'pipe', 'pipe'],
            cwd: process.cwd(),
        })
        proxyProcess = child
        child.stdout?.on('data', (d) => process.stderr.write(d))
        child.stderr?.on('data', (d) => process.stderr.write(d))
        child.on('error', (err) => {
            proxyProcess = null
            console.error('启动代理失败:', err)
        })
        child.on('exit', () => {
            proxyProcess = null
            cachedProxyUrl = null
        })
        try {
            cachedProxyUrl = await waitForProxyUrl()
            return {
                content: [{ type: 'text', text: cachedProxyUrl }],
            }
        } catch (err) {
            proxyProcess = null
            child.kill()
            return {
                content: [{ type: 'text', text: `启动失败: ${(err as Error).message}` }],
                isError: true,
            }
        }
    })

    mcpServer.registerTool('get_proxy_url', {
        description: '获取当前代理服务器 URL（用于配置系统代理或调用代理 API）。来源：本会话通过 start_proxy 启动的地址、~/.meddle/mcp-proxy-url.json，或默认 http://127.0.0.1:9001。',
        inputSchema: {},
    }, async () => {
        const url = getProxyBaseUrl()
        return { content: [{ type: 'text', text: url }] }
    })

    mcpServer.registerTool('create_session', {
        description: '创建一个新的隔离代理 session。每个 session 有独立的 MEDDLE_HOME（配置、路由、Mock）和端口，适用于多 Agent 或多项目需要隔离代理环境的场景。返回 session id、端口和代理地址。',
        inputSchema: {
            name: z.string().optional().describe('Session 标签名，用于生成易读的 session id（如 my-debug）。不传则用 session-timestamp'),
            port: z.number().optional().describe('指定端口（9000-9999）。不传则自动分配可用端口'),
        },
    }, async ({ name, port }: { name?: string; port?: number }) => {
        const id = sessionsMod.generateId(name)
        let targetPort = port
        if (targetPort) {
            if (targetPort < 9000 || targetPort > 9999) {
                return { content: [{ type: 'text', text: `--port 必须在 9000-9999 之间（传入 ${targetPort}）` }], isError: true }
            }
        } else {
            const registry = sessionsMod.readRegistry()
            targetPort = sessionsMod.allocatePort(registry) ?? undefined
            if (!targetPort) {
                return { content: [{ type: 'text', text: '没有可用端口（9000-9999），请先清理孤儿 session' }], isError: true }
            }
        }

        const sDir = sessionsMod.sessionDir(id)
        fs.mkdirSync(sDir, { recursive: true })

        const { args, options } = spawnProxyMod.buildProxySpawn({
            baseEnv: process.env,
            reentryArgv: spawnProxyMod.getReentryArgv(),
            extraEnv: {
                MEDDLE_HOME: sDir,
                PORT: String(targetPort),
                MEDDLE_SESSION_ID: id,
                MEDDLE_HEADLESS: '1',
                MEDDLE_MCP: '1',
            },
        })
        const child = spawn(process.execPath, args, {
            ...options,
            stdio: ['ignore', 'ignore', 'ignore'],
            cwd: process.cwd(),
            detached: false,
        })

        if (!child.pid) {
            return { content: [{ type: 'text', text: '子进程启动失败' }], isError: true }
        }

        try {
            await waitForSessionReady(targetPort)
        } catch (err) {
            try { child.kill('SIGTERM') } catch { /* ignore */ }
            return { content: [{ type: 'text', text: `session 启动超时: ${(err as Error).message}` }], isError: true }
        }

        try {
            sessionsMod.createSession({ id, label: name || '', port: targetPort, pid: child.pid, meddleHome: sDir })
        } catch (err) {
            try { child.kill('SIGTERM') } catch { /* ignore */ }
            return { content: [{ type: 'text', text: `注册 session 失败: ${(err as Error).message}` }], isError: true }
        }

        const proxyUrl = `http://127.0.0.1:${targetPort}`
        return {
            content: [{ type: 'text', text: JSON.stringify({ id, port: targetPort, pid: child.pid, meddleHome: sDir, proxyUrl }, null, 2) }],
        }
    })

    mcpServer.registerTool('delete_session', {
        description: '删除指定 session。终止进程并从注册表移除。--clean 同时删除该 session 的数据目录。',
        inputSchema: {
            id: z.string().describe('要删除的 session id'),
            clean: z.boolean().optional().describe('是否同时删除 session 数据目录'),
        },
    }, async ({ id, clean }: { id: string; clean?: boolean }) => {
        const record = sessionsMod.getSession(id)
        if (!record) {
            return { content: [{ type: 'text', text: `session not found: ${id}` }], isError: true }
        }

        let killed = false
        if (sessionsMod.isPidAlive(record.pid)) {
            try {
                process.kill(record.pid, 'SIGTERM')
                killed = true
            } catch {
                // Ignore if already exited.
            }
        }

        sessionsMod.deleteSession(id)

        let cleaned = false
        if (clean) {
            try {
                if (fs.existsSync(record.meddleHome)) {
                    const sessionsRoot = path.dirname(record.meddleHome)
                    const expectedRoot = path.join(resolveMeddleHome(), 'sessions')
                    if (path.resolve(sessionsRoot) === path.resolve(expectedRoot)) {
                        fs.rmSync(record.meddleHome, { recursive: true, force: true })
                        cleaned = true
                    }
                }
            } catch {
                // Ignore cleanup failure.
            }
        }

        return {
            content: [{ type: 'text', text: JSON.stringify({ id, killed, cleaned, meddleHome: record.meddleHome }, null, 2) }],
        }
    })

    mcpServer.registerTool('list_sessions', {
        description: '列出所有已注册的代理 session，包含存活状态、端口、PID、创建时间等信息。',
        inputSchema: {},
    }, async () => {
        const sessions = sessionsMod.listSessions()
        return {
            content: [{ type: 'text', text: JSON.stringify(sessions, null, 2) }],
        }
    })

    mcpServer.registerTool('mock_rule_list', {
        description: '列出所有 Mock 规则。返回 id、name、urlPattern、method、statusCode、enabled 等。可选 session 参数指定操作的 session（不传则操作默认 session）。',
        inputSchema: {
            session: z.string().optional().describe('目标 session id，不传则操作默认 session'),
        },
    }, async ({ session }: { session?: string }) => {
        try {
            const rules = await proxyApiForSession(session, 'GET', '/api/mocks')
            return { content: [{ type: 'text', text: JSON.stringify(rules, null, 2) }] }
        } catch (e) {
            return toolError(e)
        }
    })

    mcpServer.registerTool('mock_rule_add', {
        description: '添加一条 Mock 规则。匹配到的请求将返回指定状态码、响应头和响应体。可选 session 参数指定操作的 session（不传则操作默认 session）。',
        inputSchema: {
            session: z.string().optional().describe('目标 session id，不传则操作默认 session'),
            name: z.string().describe('规则名称，便于识别'),
            urlPattern: z.string().describe('URL 匹配正则或字符串，如 example\\.com/api 或 .*\\.example\\.com'),
            query: z.string().optional().describe('可选 query 匹配条件（精确 key=value 参数边界，如 window_key=A，不会前缀匹配 AB）；响应头可用 {origin} 回显 Origin'),
            method: z.string().optional().describe('HTTP 方法，如 GET、POST、* 表示全部，默认 *'),
            statusCode: z.number().optional().describe('响应状态码，默认 200'),
            headers: z.record(z.string()).optional().describe('响应头，如 {"content-type":"application/json"}'),
            body: z.string().optional().describe('响应体内容，默认空'),
            bodyType: z.string().optional().describe('body 类型，如 inline，默认 inline'),
            delay: z.number().optional().describe('延迟毫秒数，默认 0'),
            enabled: z.boolean().optional().describe('是否启用，默认 true'),
        },
    }, async (params: Record<string, any>) => {
        try {
            const { session, ...rest } = params
            const body = {
                name: rest.name ?? '',
                urlPattern: rest.urlPattern ?? '',
                query: rest.query ?? '',
                method: rest.method ?? '*',
                statusCode: rest.statusCode ?? 200,
                delay: rest.delay ?? 0,
                bodyType: rest.bodyType ?? 'inline',
                headers: rest.headers ?? {},
                body: rest.body ?? '',
                enabled: rest.enabled !== false,
            }
            const result = await proxyApiForSession(session, 'POST', '/api/mocks', body)
            const rule = result.rule || result
            return {
                content: [{ type: 'text', text: `已添加 Mock 规则 id=${rule.id}: ${rule.name} (${rule.urlPattern})` }],
            }
        } catch (e) {
            return toolError(e)
        }
    })

    mcpServer.registerTool('mock_rule_update', {
        description: '按 id 更新一条 Mock 规则，只传需要修改的字段。可选 session 参数指定操作的 session（不传则操作默认 session）。',
        inputSchema: {
            session: z.string().optional().describe('目标 session id，不传则操作默认 session'),
            id: z.number().describe('规则 id，从 mock_rule_list 获取'),
            name: z.string().optional(),
            urlPattern: z.string().optional(),
            query: z.string().optional().describe('可选 query 匹配条件'),
            method: z.string().optional(),
            statusCode: z.number().optional(),
            headers: z.record(z.string()).optional(),
            body: z.string().optional(),
            bodyType: z.string().optional(),
            delay: z.number().optional(),
            enabled: z.boolean().optional(),
        },
    }, async (params: Record<string, any>) => {
        try {
            const { session, ...rest } = params
            const id = rest.id
            const updates = { ...rest }
            delete updates.id
            if (Object.keys(updates).length === 0) {
                return { content: [{ type: 'text', text: '未提供要更新的字段' }], isError: true }
            }
            const result = await proxyApiForSession(session, 'PUT', `/api/mocks/${id}`, updates)
            const rule = result.rule || result
            return {
                content: [{ type: 'text', text: `已更新 Mock 规则 id=${id}: ${rule.name ?? '(未改)'}` }],
            }
        } catch (e) {
            return toolError(e)
        }
    })

    mcpServer.registerTool('mock_rule_delete', {
        description: '按 id 删除一条 Mock 规则。可选 session 参数指定操作的 session（不传则操作默认 session）。',
        inputSchema: {
            session: z.string().optional().describe('目标 session id，不传则操作默认 session'),
            id: z.number().describe('规则 id，从 mock_rule_list 获取'),
        },
    }, async ({ session, id }: { session?: string; id: number }) => {
        try {
            await proxyApiForSession(session, 'DELETE', `/api/mocks/${id}`)
            return { content: [{ type: 'text', text: `已删除 Mock 规则 id=${id}` }] }
        } catch (e) {
            return toolError(e)
        }
    })

    mcpServer.registerTool('route_rule_list', {
        description: '列出所有路由规则文件（每项含 readonly: true|false）；可选指定 ruleFile 获取该文件下的规则列表（pattern -> target 及 exclusions，含 readonly）。readonly 只能在 Meddle 界面中修改，MCP 没有加锁/解锁工具。可选 session 参数指定操作的 session（不传则操作默认 session）。',
        inputSchema: {
            session: z.string().optional().describe('目标 session id，不传则操作默认 session'),
            ruleFile: z.string().optional().describe('规则文件名（不含 .txt），不传则只返回文件列表'),
        },
    }, async ({ session, ruleFile }: { session?: string; ruleFile?: string }) => {
        try {
            const files = await proxyApiForSession(session, 'GET', '/api/rule-files')
            if (!ruleFile) {
                return { content: [{ type: 'text', text: JSON.stringify(files, null, 2) }] }
            }
            const name = encodeURIComponent(ruleFile.trim())
            const content = await proxyApiForSession(session, 'GET', `/api/rule-files/${name}/content`)
            const { ruleMap, excludeMap } = parseEprcWithExclusions(typeof content === 'string' ? content : String(content))
            const displayRules: Record<string, { target: string; exclusions: string[] }> = {}
            for (const [pat, tgt] of Object.entries(ruleMap)) {
                const bm = tgt.match(/\[([^\]]+)\]/)
                const displayPat = bm ? pat.replace(bm[1], bm[0]) : pat
                const displayTgt = bm ? tgt.replace(bm[0], '') : tgt
                displayRules[displayPat] = {
                    target: displayTgt,
                    exclusions: excludeMap[pat] || [],
                }
            }
            let totalExclusions = 0
            for (const exclusions of Object.values(excludeMap)) {
                totalExclusions += exclusions.length
            }
            const info = Array.isArray(files)
                ? (files as RuleFileSummary[]).find((item) => item && item.name === ruleFile.trim())
                : null
            const readonly = Boolean(info && info.readonly)
            return {
                content: [{
                    type: 'text',
                    text: JSON.stringify({ ruleFile, readonly, rules: displayRules, ruleCount: Object.keys(displayRules).length, exclusionCount: totalExclusions }, null, 2),
                }],
            }
        } catch (e) {
            return toolError(e)
        }
    })

    mcpServer.registerTool('route_rule_active_get', {
        description: '查看当前激活的路由规则文件。可选 session 参数指定操作的 session（不传则操作默认 session）。',
        inputSchema: {
            session: z.string().optional().describe('目标 session id，不传则操作默认 session'),
        },
    }, async ({ session }: { session?: string }) => {
        try {
            const files = await proxyApiForSession(session, 'GET', '/api/rule-files')
            const activeRuleFiles = Array.isArray(files)
                ? (files as RuleFileSummary[]).filter((item) => item && item.enabled)
                : []
            const currentRuleFile = activeRuleFiles.length === 1 ? activeRuleFiles[0].name : null
            return {
                content: [{
                    type: 'text',
                    text: JSON.stringify({
                        currentRuleFile,
                        activeRuleFiles: activeRuleFiles.map((item) => item.name),
                        count: activeRuleFiles.length,
                    }, null, 2),
                }],
            }
        } catch (e) {
            return toolError(e)
        }
    })

    mcpServer.registerTool('route_rule_active_set', {
        description: '设置当前激活的路由规则文件。会改变启用状态的规则集中若有只读规则集则整体拒绝、不做任何修改：' + READONLY_NOTE + '可选 session 参数指定操作的 session（不传则操作默认 session）。',
        inputSchema: {
            session: z.string().optional().describe('目标 session id，不传则操作默认 session'),
            ruleFile: z.string().describe('要设为当前激活的规则文件名（不含 .txt）'),
        },
    }, async ({ session, ruleFile }: { session?: string; ruleFile: string }) => {
        try {
            const targetName = ruleFile.trim()
            const files = await proxyApiForSession(session, 'GET', '/api/rule-files')
            if (!Array.isArray(files)) {
                throw new Error('规则文件列表返回格式错误')
            }
            const list = files as RuleFileSummary[]
            const targetFile = list.find((item) => item && item.name === targetName)
            if (!targetFile) {
                return { content: [{ type: 'text', text: `未找到规则文件: ${targetName}` }], isError: true }
            }

            const blocked = list.find((item) => item && item.readonly && !!item.enabled !== (item.name === targetName))
            if (blocked) return rulesetReadonlyResult(blocked.name)

            for (const item of list) {
                const nextEnabled = item.name === targetName
                if (!!item.enabled === nextEnabled) continue
                const name = encodeURIComponent(item.name)
                await proxyApiForSession(session, 'PUT', `/api/rule-files/${name}`, { enabled: nextEnabled })
            }

            return {
                content: [{
                    type: 'text',
                    text: `已将当前激活路由规则设置为: ${targetName}`,
                }],
            }
        } catch (e) {
            return toolError(e)
        }
    })

    mcpServer.registerTool('route_rule_create_file', {
        description: '创建新的路由规则文件（新文件默认可读写）。同名规则文件已存在时失败，不会覆盖已有规则集，因此只读规则集会被拒绝。可选 session 参数指定操作的 session（不传则操作默认 session）。',
        inputSchema: {
            session: z.string().optional().describe('目标 session id，不传则操作默认 session'),
            name: z.string().describe('规则文件名称（不含 .txt），如 dev、staging；非法字符会被替换为下划线'),
            content: z.string().optional().describe('初始规则内容，每行一条规则。格式：「pattern1 pattern2 ... !exclusion1 !exclusion2 ... target」。规则：多个 pattern 共享同一 target；target 固定在最后；! 前缀表示 exclusion。pattern 匹配完整 URL，支持正则/通配符(如 *.wps.cn)/[marker]路径重写。target 若仅 host:port 则继承原请求协议/path/query。'),
            enabled: z.boolean().optional().describe('是否加入当前启用的规则集，默认 true'),
        },
    }, async ({ session, name, content = '', enabled = true }: { session?: string; name: string; content?: string; enabled?: boolean }) => {
        try {
            const body = { name: name.trim(), content: content.trim(), enabled }
            const result = await proxyApiForSession(session, 'POST', '/api/rule-files', body)
            const rf = result.ruleFile || result
            return {
                content: [{
                    type: 'text',
                    text: `已创建规则文件: ${rf.name}（启用: ${rf.enabled}，规则数: ${rf.ruleCount ?? 0}）`,
                }],
            }
        } catch (e) {
            return toolError(e)
        }
    })

    mcpServer.registerTool('route_rule_add', {
        description: '在指定规则文件中添加一条路由规则（pattern -> target）。若 pattern 已存在则覆盖其 target。exclusions 不传时保留该规则原有的排除规则（新规则无排除规则），传 [] 清空。只改这一行，文件中的注释、空行和其他规则保持原样。' + READONLY_NOTE + '可选 session 参数指定操作的 session（不传则操作默认 session）。',
        inputSchema: {
            session: z.string().optional().describe('目标 session id，不传则操作默认 session'),
            ruleFile: z.string().describe('规则文件名（不含 .txt）'),
            pattern: z.string().describe('匹配完整请求 URL。支持：(1) 正则表达式，如 ^https://a\\.com/api； (2) 通配符，如 *.wps.cn 匹配 wps.cn、plus.wps.cn、deep.plus.wps.cn；(3) [marker] 路径重写，如 ^https://cdn.com/[assets] 将 assets 后的路径拼接到 target'),
            target: z.string().describe('转发目标。若仅 host:port 则继承原请求的协议、pathname、query；若完整 URL 则直接使用；若原请求是 websocket 而 target 是 http(s)，自动转为 ws(s)'),
            exclusions: z.array(z.string()).optional().describe('排除规则列表，匹配完整 URL。若任一 exclusion 命中则跳过此规则继续匹配下一条。如 ["api/health", "^https://a\\.com/internal"]。不传时保留该规则原有的排除规则（新规则无排除规则）；传 [] 清空'),
        },
    }, async ({ session, ruleFile, pattern, target, exclusions }: { session?: string; ruleFile: string; pattern: string; target: string; exclusions?: string[] }) => {
        try {
            const name = encodeURIComponent(ruleFile.trim())
            let content: unknown
            try {
                content = await proxyApiForSession(session, 'GET', `/api/rule-files/${name}/content`)
            } catch (err) {
                return { content: [{ type: 'text', text: `规则文件不存在或代理未启动: ${(err as Error).message}` }], isError: true }
            }
            const text = typeof content === 'string' ? content : String(content)
            const { content: newContent } = ruleFileEditMod.addRouteRule(text, {
                pattern: pattern.trim(),
                target: target.trim(),
                exclusions,
            })
            await proxyApiForSession(session, 'PUT', `/api/rule-files/${name}/content`, { content: newContent })
            const exclusionInfo = exclusions && exclusions.length > 0 ? `，排除规则: ${exclusions.join(', ')}` : ''
            return { content: [{ type: 'text', text: `已添加规则: ${pattern} -> ${target}${exclusionInfo}` }] }
        } catch (e) {
            return toolError(e)
        }
    })

    mcpServer.registerTool('route_rule_update', {
        description: '修改指定规则文件中某条规则的 target 和 exclusions（按 pattern 查找）。exclusions 不传时保留该规则原有的排除规则，传 [] 清空。只改这一行，文件中的注释、空行和其他规则保持原样。' + READONLY_NOTE + '可选 session 参数指定操作的 session（不传则操作默认 session）。',
        inputSchema: {
            session: z.string().optional().describe('目标 session id，不传则操作默认 session'),
            ruleFile: z.string().describe('规则文件名（不含 .txt）'),
            pattern: z.string().describe('要修改的 pattern（需与现有规则一致，支持带 [marker] 的写法）'),
            newTarget: z.string().optional().describe('新的转发目标。若仅 host:port 则继承原请求的协议、pathname、query；若完整 URL 则直接使用'),
            exclusions: z.array(z.string()).optional().describe('新的排除规则列表，匹配完整 URL。不传时保留该规则原有的排除规则；传 [] 清空'),
        },
    }, async ({ session, ruleFile, pattern, newTarget, exclusions }: { session?: string; ruleFile: string; pattern: string; newTarget?: string; exclusions?: string[] }) => {
        try {
            const name = encodeURIComponent(ruleFile.trim())
            const pat = pattern.trim()
            let content: unknown
            try {
                content = await proxyApiForSession(session, 'GET', `/api/rule-files/${name}/content`)
            } catch (err) {
                return { content: [{ type: 'text', text: `规则文件不存在或代理未启动: ${(err as Error).message}` }], isError: true }
            }
            const text = typeof content === 'string' ? content : String(content)
            const result = ruleFileEditMod.updateRouteRule(text, {
                pattern: pat,
                target: newTarget ? newTarget.trim() : undefined,
                exclusions,
            })
            if (!result.found) {
                return { content: [{ type: 'text', text: `未找到 pattern: ${pat}` }], isError: true }
            }
            await proxyApiForSession(session, 'PUT', `/api/rule-files/${name}/content`, { content: result.content })
            const targetInfo = newTarget ? `目标: ${newTarget}` : ''
            const exclusionInfo = exclusions !== undefined
                ? (exclusions.length > 0 ? `排除规则: ${exclusions.join(', ')}` : '已清除排除规则')
                : ''
            const parts = [targetInfo, exclusionInfo].filter(Boolean).join(', ')
            return { content: [{ type: 'text', text: `已更新规则: ${pat}${parts ? ` (${parts})` : ''}` }] }
        } catch (e) {
            return toolError(e)
        }
    })

    mcpServer.registerTool('route_rule_delete', {
        description: '从指定规则文件中删除一条路由规则（按 pattern）。' + READONLY_NOTE + '可选 session 参数指定操作的 session（不传则操作默认 session）。',
        inputSchema: {
            session: z.string().optional().describe('目标 session id，不传则操作默认 session'),
            ruleFile: z.string().describe('规则文件名（不含 .txt）'),
            pattern: z.string().describe('要删除的 pattern（需与现有规则一致，支持带 [marker] 的写法）'),
        },
    }, async ({ session, ruleFile, pattern }: { session?: string; ruleFile: string; pattern: string }) => {
        try {
            const name = encodeURIComponent(ruleFile.trim())
            const pat = pattern.trim()
            let content: unknown
            try {
                content = await proxyApiForSession(session, 'GET', `/api/rule-files/${name}/content`)
            } catch (err) {
                return { content: [{ type: 'text', text: `规则文件不存在或代理未启动: ${(err as Error).message}` }], isError: true }
            }
            const text = typeof content === 'string' ? content : String(content)
            const result = ruleFileEditMod.deleteRouteRule(text, { pattern: pat })
            if (!result.found) {
                return { content: [{ type: 'text', text: `未找到 pattern: ${pat}` }], isError: true }
            }
            await proxyApiForSession(session, 'PUT', `/api/rule-files/${name}/content`, { content: result.content })
            return { content: [{ type: 'text', text: `已删除规则: ${pat}` }] }
        } catch (e) {
            return toolError(e)
        }
    })

    mcpServer.registerTool('route_preview', {
        description: '预览指定 URL 的路由转发目标。模拟路由匹配过程，返回命中的规则、目标地址等。可选 session 参数指定操作的 session（不传则操作默认 session）。',
        inputSchema: {
            session: z.string().optional().describe('目标 session id，不传则操作默认 session'),
            url: z.string().describe('待预览的完整 URL，如 https://api.example.com/v1/users'),
            ruleFile: z.string().optional().describe('可选的规则文件名（不含 .txt），不传则使用所有已激活的规则文件'),
            rulesText: z.string().optional().describe('可选的自定义规则文本（多行），用于测试临时规则；若提供则忽略 ruleFile 参数'),
        },
    }, async ({ session, url, ruleFile, rulesText }: { session?: string; url: string; ruleFile?: string; rulesText?: string }) => {
        try {
            let actualRulesText = rulesText

            if (!actualRulesText) {
                if (ruleFile) {
                    const content = await proxyApiForSession(session, 'GET', `/api/rule-files/${encodeURIComponent(ruleFile.trim())}/content`)
                    actualRulesText = typeof content === 'string' ? content : String(content)
                } else {
                    const files = await proxyApiForSession(session, 'GET', '/api/rule-files')
                    const activeFiles = Array.isArray(files)
                        ? (files as RuleFileSummary[]).filter((item) => item && item.enabled)
                        : []

                    const contents: string[] = []
                    for (const file of activeFiles) {
                        const content = await proxyApiForSession(session, 'GET', `/api/rule-files/${encodeURIComponent(file.name)}/content`)
                        if (content) {
                            contents.push(typeof content === 'string' ? content : String(content))
                        }
                    }
                    actualRulesText = contents.join('\n')
                }
            }

            if (!actualRulesText || !actualRulesText.trim()) {
                return {
                    content: [{ type: 'text', text: '无可用规则：请先创建并激活路由规则文件，或提供 rulesText 参数' }],
                    isError: true,
                }
            }

            const result = await proxyApiForSession(session, 'POST', '/api/rules/preview', { url: url.trim(), rulesText: actualRulesText })

            const output: Record<string, unknown> = {
                inputUrl: result.inputUrl,
                matched: result.matched,
                resolvedUrl: result.resolvedUrl,
                notes: result.notes,
            }

            if (result.matched && result.matchedRule) {
                output.matchedRule = {
                    pattern: result.matchedRule.pattern,
                    target: result.matchedRule.target,
                    kind: result.matchedRule.kind,
                }
            }

            return {
                content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
            }
        } catch (e) {
            return toolError(e)
        }
    })

    async function main(): Promise<void> {
        if (process.env.MEDDLE_MCP_HTTP === '1' || process.env.MEDDLE_MCP_HTTP === 'true') {
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js')
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { createMcpExpressApp } = require('@modelcontextprotocol/sdk/server/express.js')
            const host = process.env.MEDDLE_BIND_HOST || '127.0.0.1'
            const port = parseInt(process.env.MEDDLE_MCP_PORT || '9010', 10)
            const token = (process.env.MEDDLE_MCP_TOKEN || '').trim() || null

            function authOk(req: { headers: Record<string, string | string[] | undefined> }): boolean {
                if (!token) return true
                const header = req.headers['authorization'] || req.headers['x-mcp-token'] || ''
                if (Array.isArray(header)) return false
                if (header.startsWith('Bearer ')) {
                    const candidate = header.slice(7)
                    return candidate.length === token.length && crypto.timingSafeEqual(
                        Buffer.from(candidate),
                        Buffer.from(token),
                    )
                }
                return header === token
            }

            const app = createMcpExpressApp({ host })
            app.use((req: any, res: any, next: () => void) => {
                if (!authOk(req)) {
                    res.status(401).json({ error: 'authentication required' })
                    return
                }
                next()
            })

            const transport = new StreamableHTTPServerTransport({
                sessionIdGenerator: () => crypto.randomUUID(),
                enableJsonResponse: true,
            })
            await mcpServer.connect(transport)
            app.all('/', async (req: any, res: any) => {
                try {
                    await transport.handleRequest(req, res, req.body)
                } catch (err) {
                    const message = err && typeof err === 'object' && 'message' in err
                        ? String((err as { message?: unknown }).message)
                        : String(err)
                    console.error('MCP HTTP request error:', message)
                    if (!res.headersSent) {
                        res.status(500).json({
                            jsonrpc: '2.0',
                            error: { code: -32603, message },
                            id: null,
                        })
                    }
                }
            })

            const server = app.listen(port, host, () => {
                console.log(`MCP HTTP server listening on http://${host}:${port}${token ? ' (token auth)' : ''}`)
            })
            server.on('error', (err: Error) => {
                console.error('MCP HTTP server error:', err.message)
                process.exit(1)
            })
            return
        }

        const transport = new StdioServerTransport()
        await mcpServer.connect(transport)
    }

    main().catch((err) => {
        console.error('MCP Server error:', err)
        process.exit(1)
    })
}
