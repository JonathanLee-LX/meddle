import type { AIConfig } from '@/lib/ai-config-store'

export interface ServerAICompletionRequest {
  aiConfig: Partial<AIConfig> & { id?: string }
  systemPrompt?: string
  userPrompt: string
  temperature?: number
  maxTokens?: number
}

/**
 * Send non-streaming AI completions through the Meddle backend so stored API
 * keys never need to be exposed unmasked to the browser.
 */
export async function requestServerAICompletion(input: ServerAICompletionRequest): Promise<string> {
  const response = await fetch('/api/ai/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })

  const contentType = response.headers.get('content-type') || ''
  const data = contentType.includes('application/json')
    ? await response.json().catch(() => null) as { status?: string; content?: unknown; error?: string } | null
    : null

  if (!response.ok || typeof data?.content !== 'string' || !data.content) {
    throw new Error(data?.error || `AI 请求失败 (${response.status})`)
  }
  return data.content
}
