import * as fs from 'fs'

export const MASKED_API_KEY_PREFIX = '••••••••'

export function isMaskedApiKey(value: unknown): boolean {
    return typeof value === 'string' && value.startsWith(MASKED_API_KEY_PREFIX)
}

export function maskApiKey(raw: unknown): string {
    if (typeof raw !== 'string' || !raw) return ''
    if (isMaskedApiKey(raw)) return raw
    return raw.length >= 8
        ? `${MASKED_API_KEY_PREFIX}${raw.slice(-4)}`
        : MASKED_API_KEY_PREFIX
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null
}

function maskModelList(models: unknown): unknown {
    if (!Array.isArray(models)) return models
    return models.map((item) => {
        const model = asRecord(item)
        if (!model) return item
        return {
            ...model,
            apiKey: maskApiKey(model.apiKey),
        }
    })
}

export function maskSettingsSecrets<T>(settings: T): T {
    const root = asRecord(settings)
    if (!root) return settings
    const aiConfig = asRecord(root.aiConfig)
    if (!aiConfig) return settings

    return {
        ...root,
        aiConfig: {
            ...aiConfig,
            apiKey: maskApiKey(aiConfig.apiKey),
            ...(Array.isArray(aiConfig.models) ? { models: maskModelList(aiConfig.models) } : {}),
        },
    } as T
}

function findMatchingStoredModel(
    incoming: Record<string, unknown>,
    storedModels: unknown[],
): Record<string, unknown> | null {
    const id = typeof incoming.id === 'string' && incoming.id ? incoming.id : ''
    if (id) {
        for (const candidate of storedModels) {
            const record = asRecord(candidate)
            if (record && record.id === id) return record
        }
    }
    const provider = incoming.provider
    const baseUrl = incoming.baseUrl
    const model = incoming.model
    if (provider && baseUrl && model) {
        for (const candidate of storedModels) {
            const record = asRecord(candidate)
            if (record && record.provider === provider && record.baseUrl === baseUrl && record.model === model) {
                return record
            }
        }
    }
    return null
}

export function restoreMaskedSettingsSecrets(
    next: Record<string, unknown>,
    current: Record<string, unknown>,
): Record<string, unknown> {
    const nextAi = asRecord(next.aiConfig)
    if (!nextAi) return next
    const currentAi = asRecord(current.aiConfig) || {}
    const currentModels = Array.isArray(currentAi.models) ? currentAi.models : []

    const restoredAi: Record<string, unknown> = { ...nextAi }
    if (isMaskedApiKey(restoredAi.apiKey)) {
        restoredAi.apiKey = typeof currentAi.apiKey === 'string' && !isMaskedApiKey(currentAi.apiKey)
            ? currentAi.apiKey
            : ''
    }

    if (Array.isArray(restoredAi.models)) {
        restoredAi.models = restoredAi.models.map((item) => {
            const model = asRecord(item)
            if (!model || !isMaskedApiKey(model.apiKey)) return item
            const stored = findMatchingStoredModel(model, currentModels)
            const storedKey = stored && typeof stored.apiKey === 'string' && !isMaskedApiKey(stored.apiKey)
                ? stored.apiKey
                : ''
            return { ...model, apiKey: storedKey }
        })
    }

    return {
        ...next,
        aiConfig: restoredAi,
    }
}

export interface ResolvableAiConfig {
    id?: string
    provider?: string
    apiKey?: string
    baseUrl?: string
    model?: string
}

export function resolveServerAiConfig<T extends ResolvableAiConfig>(
    incoming: T | undefined,
    settingsPath: string,
): T {
    if (!incoming) return incoming as unknown as T
    if (typeof incoming.apiKey === 'string' && incoming.apiKey.trim() !== '' && !isMaskedApiKey(incoming.apiKey)) {
        return incoming
    }

    let storedAi: Record<string, unknown> | null = null
    try {
        if (fs.existsSync(settingsPath)) {
            const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as unknown
            storedAi = asRecord(asRecord(parsed)?.aiConfig)
        }
    } catch {
        storedAi = null
    }

    let resolvedKey = ''
    if (storedAi) {
        const storedModels = Array.isArray(storedAi.models) ? storedAi.models : []
        const matched = findMatchingStoredModel(incoming as unknown as Record<string, unknown>, storedModels)
        if (matched && typeof matched.apiKey === 'string' && !isMaskedApiKey(matched.apiKey)) {
            resolvedKey = matched.apiKey
        } else if (typeof storedAi.activeModelId === 'string' && storedAi.activeModelId) {
            const active = findMatchingStoredModel({ id: storedAi.activeModelId }, storedModels)
            if (active && typeof active.apiKey === 'string' && !isMaskedApiKey(active.apiKey)) {
                resolvedKey = active.apiKey
            }
        }
        if (!resolvedKey && typeof storedAi.apiKey === 'string' && !isMaskedApiKey(storedAi.apiKey)) {
            resolvedKey = storedAi.apiKey
        }
    }

    return {
        ...incoming,
        apiKey: resolvedKey,
    }
}
