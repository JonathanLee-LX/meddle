import type { Logger, PluginManifest } from './types'

export type PluginPermission =
    | 'proxy:read'
    | 'proxy:write'
    | 'response:shortcircuit'
    | 'config:read'
    | 'config:write'
    | 'storage:read'
    | 'storage:write'
    | 'network:outbound'

export type PermissionGuardMode = 'enforce' | 'audit' | 'off'

export interface PermissionAuditEvent {
    ts: number
    pluginId: string
    api: string
    permission: PluginPermission
    decision: 'allow' | 'deny'
    mode: PermissionGuardMode
    hookName?: string
    reason?: string
}

export interface PermissionAuditSummary {
    mode: PermissionGuardMode
    totalChecks: number
    allowed: number
    denied: number
    deniedByPlugin: Record<string, number>
    recentDenials: PermissionAuditEvent[]
}

export interface PermissionGuard {
    readonly mode: PermissionGuardMode
    hasPermission(manifest: PluginManifest, permission: PluginPermission): boolean
    assertPermission(
        manifest: PluginManifest,
        permission: PluginPermission,
        api: string,
        hookName?: string,
    ): boolean
    getSummary(): PermissionAuditSummary
    reset(): void
}

export class PermissionDeniedError extends Error {
    readonly code = 'PLUGIN_PERMISSION_DENIED'
    readonly pluginId: string
    readonly permission: PluginPermission
    readonly api: string

    constructor(pluginId: string, permission: PluginPermission, api: string) {
        super(`Plugin "${pluginId}" lacks required permission "${permission}" for ${api}`)
        this.name = 'PermissionDeniedError'
        this.pluginId = pluginId
        this.permission = permission
        this.api = api
    }
}

export function parsePermissionMode(raw?: string | null): PermissionGuardMode {
    const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
    if (normalized === 'audit') return 'audit'
    if (normalized === 'off') return 'off'
    return 'enforce'
}

export function createPermissionGuard(options: {
    mode?: PermissionGuardMode
    maxRecentDenials?: number
    logger?: Logger
} = {}): PermissionGuard {
    const mode: PermissionGuardMode = options.mode ?? 'enforce'
    const maxRecentDenials = Math.max(1, options.maxRecentDenials ?? 50)
    const logger = options.logger

    let totalChecks = 0
    let allowed = 0
    let denied = 0
    const deniedByPlugin: Record<string, number> = {}
    const recentDenials: PermissionAuditEvent[] = []

    const hasPermission = (manifest: PluginManifest, permission: PluginPermission): boolean => {
        return Array.isArray(manifest?.permissions) && manifest.permissions.includes(permission)
    }

    const assertPermission = (
        manifest: PluginManifest,
        permission: PluginPermission,
        api: string,
        hookName?: string,
    ): boolean => {
        if (mode === 'off') return true

        totalChecks += 1
        if (hasPermission(manifest, permission)) {
            allowed += 1
            return true
        }

        const pluginId = manifest?.id || 'unknown'
        denied += 1
        deniedByPlugin[pluginId] = (deniedByPlugin[pluginId] || 0) + 1

        const event: PermissionAuditEvent = {
            ts: Date.now(),
            pluginId,
            api,
            permission,
            decision: 'deny',
            mode,
            ...(hookName ? { hookName } : {}),
            reason: `missing permission: ${permission}`,
        }
        recentDenials.push(event)
        if (recentDenials.length > maxRecentDenials) {
            recentDenials.shift()
        }

        logger?.warn?.(
            `[permission-guard] ${mode === 'enforce' ? 'denied' : 'audit-denied'} ${pluginId} calling ${api} (requires ${permission}${hookName ? ` in ${hookName}` : ''})`,
        )

        if (mode === 'enforce') {
            throw new PermissionDeniedError(pluginId, permission, api)
        }
        return false
    }

    const getSummary = (): PermissionAuditSummary => ({
        mode,
        totalChecks,
        allowed,
        denied,
        deniedByPlugin: { ...deniedByPlugin },
        recentDenials: recentDenials.map((event) => ({ ...event })),
    })

    const reset = (): void => {
        totalChecks = 0
        allowed = 0
        denied = 0
        for (const key of Object.keys(deniedByPlugin)) {
            delete deniedByPlugin[key]
        }
        recentDenials.length = 0
    }

    return {
        mode,
        hasPermission,
        assertPermission,
        getSummary,
        reset,
    }
}
