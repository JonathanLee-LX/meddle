import type { Application, Request, Response } from 'express'
import type { ServerContext } from './index'
import { resolveServerAiConfig } from './ai-secrets'

const AI_REQUEST_TIMEOUT_MS = 60_000
const MAX_TOKENS_LIMIT = 8000

function isValidHttpUrl(raw: string): boolean {
    try {
        const parsed = new URL(raw)
        return parsed.protocol === 'http:' || parsed.protocol === 'https:'
    } catch {
        return false
    }
}

export function registerAiRoutes(app: Application, ctx: ServerContext): void {
    app.post('/api/ai/complete', async (req: Request, res: Response) => {
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Cache-Control', 'no-store')

        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
            ? req.body as Record<string, unknown>
            : null
        if (!body) {
            res.status(400).json({ error: '请求体必须是 JSON 对象' })
            return
        }

        const rawAiConfig = body.aiConfig && typeof body.aiConfig === 'object' && !Array.isArray(body.aiConfig)
            ? body.aiConfig as Record<string, unknown>
            : null
        if (!rawAiConfig) {
            res.status(400).json({ error: '缺少 aiConfig 配置' })
            return
        }

        const userPrompt = typeof body.userPrompt === 'string' ? body.userPrompt : ''
        if (!userPrompt.trim()) {
            res.status(400).json({ error: '缺少 userPrompt' })
            return
        }
        const systemPrompt = typeof body.systemPrompt === 'string'
            ? body.systemPrompt
            : 'You are a helpful assistant.'
        const temperature = typeof body.temperature === 'number' && Number.isFinite(body.temperature)
            ? body.temperature
            : 0.3
        const rawMaxTokens = typeof body.maxTokens === 'number' && Number.isFinite(body.maxTokens)
            ? Math.floor(body.maxTokens)
            : 2000
        const maxTokens = Math.min(MAX_TOKENS_LIMIT, Math.max(1, rawMaxTokens))

        const resolved = resolveServerAiConfig(rawAiConfig, ctx.settingsPath)
        const provider = resolved.provider
        const baseUrl = typeof resolved.baseUrl === 'string' ? resolved.baseUrl.trim() : ''
        const model = typeof resolved.model === 'string' ? resolved.model.trim() : ''
        const apiKey = typeof resolved.apiKey === 'string' ? resolved.apiKey.trim() : ''

        if (provider !== 'openai' && provider !== 'anthropic') {
            res.status(400).json({ error: 'AI provider 无效，仅支持 openai 或 anthropic' })
            return
        }
        if (!baseUrl || !isValidHttpUrl(baseUrl)) {
            res.status(400).json({ error: 'AI baseUrl 必须是合法的 http/https URL' })
            return
        }
        if (!model) {
            res.status(400).json({ error: '缺少模型名称' })
            return
        }
        if (!apiKey) {
            res.status(400).json({ error: '缺少有效的 API Key' })
            return
        }

        const providerLabel = provider === 'anthropic' ? 'Anthropic' : 'OpenAI'
        const headers: Record<string, string> = { 'Content-Type': 'application/json' }
        let payload: Record<string, unknown>

        if (provider === 'anthropic') {
            headers['x-api-key'] = apiKey
            headers['anthropic-version'] = '2023-06-01'
            payload = {
                model,
                max_tokens: maxTokens,
                system: systemPrompt,
                messages: [{ role: 'user', content: userPrompt }],
                temperature,
            }
        } else {
            headers['Authorization'] = `Bearer ${apiKey}`
            payload = {
                model,
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: userPrompt },
                ],
                temperature,
                max_tokens: maxTokens,
            }
        }

        try {
            const response = await fetch(baseUrl, {
                method: 'POST',
                headers,
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(AI_REQUEST_TIMEOUT_MS),
            })

            if (!response.ok) {
                const errorText = await response.text()
                res.status(502).json({ error: `${providerLabel} API 错误 (${response.status}): ${errorText}` })
                return
            }

            const data = await response.json() as {
                content?: Array<{ text?: unknown }>
                choices?: Array<{ message?: { content?: unknown } }>
            }
            const content = provider === 'anthropic'
                ? data.content?.[0]?.text
                : data.choices?.[0]?.message?.content

            if (typeof content !== 'string' || !content) {
                res.status(502).json({ error: `${providerLabel} 返回了空结果` })
                return
            }

            res.status(200).json({ status: 'success', content })
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err)
            res.status(502).json({ error: `${providerLabel} 请求失败: ${message}` })
        }
    })
}
