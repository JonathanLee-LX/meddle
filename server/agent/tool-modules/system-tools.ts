import { refreshConfig } from '../../config'
import { reloadPlugins, setPluginEnabled } from '../../plugins'
import { normalizePipelineMode, resetShadowStats, setPipelineMode, type PipelineMode } from '../../pipeline'
import type { AgentTool, AgentToolContext } from '../types'
import { asOptionalBoolean, asString } from './shared'

function normalizePipelineModeInput(input: Record<string, unknown>): { mode: PipelineMode } {
    const mode = normalizePipelineMode(input.mode)
    if (!mode) {
        throw new Error('mode 必须是 off、shadow 或 on')
    }
    return { mode }
}

function normalizePluginToggleInput(input: Record<string, unknown>): { pluginId: string; enabled: boolean } {
    const pluginId = asString(input.pluginId ?? input.id, 'pluginId')
    const enabled = asOptionalBoolean(input.enabled)
    if (enabled === undefined) {
        throw new Error('缺少 enabled')
    }
    return { pluginId, enabled }
}

function getPluginState(ctx: AgentToolContext, pluginId: string): string {
    const plugin = ctx.serverContext.pluginManager.getAll().find((item) => item.manifest.id === pluginId)
    if (!plugin) {
        throw new Error(`未找到插件: ${pluginId}`)
    }
    return ctx.serverContext.pluginManager.getState(pluginId)
}

function buildPluginList(ctx: AgentToolContext) {
    const pluginStats = ctx.serverContext.hookDispatcher.getPluginStats ? ctx.serverContext.hookDispatcher.getPluginStats() : {}
    const plugins = ctx.serverContext.pluginManager.getAll().map((plugin) => ({
        id: plugin.manifest.id,
        name: plugin.manifest.name,
        version: plugin.manifest.version,
        hooks: plugin.manifest.hooks,
        permissions: plugin.manifest.permissions,
        priority: plugin.manifest.priority,
        state: ctx.serverContext.pluginManager.getState(plugin.manifest.id),
        stats: pluginStats[plugin.manifest.id] || null,
    }))
    return {
        mode: ctx.serverContext.requestPipeline.mode,
        total: plugins.length,
        plugins,
    }
}

function buildPipelineStatus(ctx: AgentToolContext) {
    return {
        mode: ctx.serverContext.requestPipeline.mode,
        shadowStats: ctx.serverContext.shadowCompareTracker.getStats(),
        onModeGate: ctx.serverContext.onModeGate.getStats(),
    }
}

function createPluginListTool(): AgentTool {
    return {
        name: 'plugin_list',
        description: '查看当前插件列表、状态、hooks、权限和执行统计。',
        risk: 'read',
        requiresConfirmation: false,
        parameters: {
            type: 'object',
            properties: {},
            additionalProperties: false,
        },
        execute(_input, ctx) {
            return buildPluginList(ctx)
        },
    }
}

function createPluginHealthTool(): AgentTool {
    return {
        name: 'plugin_health_get',
        description: '查看插件健康概览，包括插件状态和 hook 统计。',
        risk: 'read',
        requiresConfirmation: false,
        parameters: {
            type: 'object',
            properties: {},
            additionalProperties: false,
        },
        execute(_input, ctx) {
            const pluginStats = ctx.serverContext.hookDispatcher.getPluginStats ? ctx.serverContext.hookDispatcher.getPluginStats() : {}
            const pluginStates: Record<string, string> = {}
            const plugins = ctx.serverContext.pluginManager.getAll().map((plugin) => {
                pluginStates[plugin.manifest.id] = ctx.serverContext.pluginManager.getState(plugin.manifest.id)
                return {
                    id: plugin.manifest.id,
                    name: plugin.manifest.name,
                    version: plugin.manifest.version,
                    hooks: plugin.manifest.hooks,
                    permissions: plugin.manifest.permissions,
                    priority: plugin.manifest.priority,
                }
            })
            return {
                mode: ctx.serverContext.requestPipeline.mode,
                total: plugins.length,
                plugins,
                pluginStates,
                pluginStats,
            }
        },
    }
}

function createPluginToggleTool(): AgentTool {
    return {
        name: 'plugin_toggle',
        description: '启用或禁用指定插件。该工具会修改运行态和 settings.json，执行前必须确认。',
        risk: 'write',
        requiresConfirmation: true,
        parameters: {
            type: 'object',
            properties: {
                pluginId: { type: 'string', description: '插件 ID。也兼容 id 字段。' },
                id: { type: 'string', description: '插件 ID，兼容简写。' },
                enabled: { type: 'boolean', description: 'true 表示启用，false 表示禁用。' },
            },
            required: ['enabled'],
            additionalProperties: false,
        },
        prepareConfirmation(input, ctx) {
            const normalized = normalizePluginToggleInput(input)
            const currentState = getPluginState(ctx, normalized.pluginId)
            const nextState = normalized.enabled ? 'running' : 'disabled'
            return {
                summary: `${normalized.enabled ? '启用' : '禁用'}插件：${normalized.pluginId}`,
                diff: [
                    `- ${normalized.pluginId}: state=${currentState}`,
                    `+ ${normalized.pluginId}: state=${nextState}`,
                ].join('\n'),
                preview: {
                    pluginId: normalized.pluginId,
                    currentState,
                    nextState,
                },
                input: normalized,
            }
        },
        execute(input, ctx) {
            const normalized = normalizePluginToggleInput(input)
            return setPluginEnabled(ctx.serverContext, normalized.pluginId, normalized.enabled)
        },
    }
}

function createPluginReloadTool(): AgentTool {
    return {
        name: 'plugin_reload',
        description: '热加载自定义插件。该工具会重新扫描并注册本地插件，执行前必须确认。',
        risk: 'write',
        requiresConfirmation: true,
        parameters: {
            type: 'object',
            properties: {},
            additionalProperties: false,
        },
        prepareConfirmation() {
            return {
                summary: '热加载自定义插件',
                diff: [
                    '- 当前自定义插件注册状态',
                    '+ 重新扫描并加载自定义插件',
                ].join('\n'),
                preview: {},
                input: {},
            }
        },
        execute(_input, ctx) {
            return reloadPlugins(ctx.serverContext)
        },
    }
}

function createPipelineStatusTool(): AgentTool {
    return {
        name: 'pipeline_status_get',
        description: '查看 request pipeline 当前模式、shadow 统计和 on-mode gate 统计。',
        risk: 'read',
        requiresConfirmation: false,
        parameters: {
            type: 'object',
            properties: {},
            additionalProperties: false,
        },
        execute(_input, ctx) {
            return buildPipelineStatus(ctx)
        },
    }
}

function createPipelineShadowStatsResetTool(): AgentTool {
    return {
        name: 'pipeline_shadow_stats_reset',
        description: '重置 request pipeline 的 shadow 比对统计和 on-mode gate 统计。执行前必须确认。',
        risk: 'destructive',
        requiresConfirmation: true,
        parameters: {
            type: 'object',
            properties: {},
            additionalProperties: false,
        },
        prepareConfirmation(_input, ctx) {
            return {
                summary: '重置 shadow 统计',
                diff: [
                    `- shadowStats=${JSON.stringify(ctx.serverContext.shadowCompareTracker.getStats())}`,
                    `- onModeGate=${JSON.stringify(ctx.serverContext.onModeGate.getStats())}`,
                    '+ shadowStats=reset',
                    '+ onModeGate=reset',
                ].join('\n'),
                preview: buildPipelineStatus(ctx),
                input: {},
            }
        },
        execute(_input, ctx) {
            return resetShadowStats(ctx.serverContext)
        },
    }
}

function createPipelineModeSetTool(): AgentTool {
    return {
        name: 'pipeline_mode_set',
        description: '切换插件 request pipeline 模式，可选 off、shadow、on。该工具会修改运行态和 settings.json，执行前必须确认。',
        risk: 'write',
        requiresConfirmation: true,
        parameters: {
            type: 'object',
            properties: {
                mode: { type: 'string', description: '目标模式：off、shadow 或 on。' },
            },
            required: ['mode'],
            additionalProperties: false,
        },
        prepareConfirmation(input, ctx) {
            const normalized = normalizePipelineModeInput(input)
            const current = ctx.serverContext.requestPipeline.mode
            return {
                summary: `切换插件模式：${current} -> ${normalized.mode}`,
                diff: [
                    `- pluginMode=${current}`,
                    `+ pluginMode=${normalized.mode}`,
                ].join('\n'),
                preview: {
                    currentMode: current,
                    nextMode: normalized.mode,
                },
                input: normalized,
            }
        },
        execute(input, ctx) {
            const normalized = normalizePipelineModeInput(input)
            return setPipelineMode(ctx.serverContext, normalized.mode)
        },
    }
}

function createConfigRefreshTool(): AgentTool {
    return {
        name: 'config_refresh',
        description: '刷新本地配置，重新加载路由规则和 Mock 规则。执行前必须确认。',
        risk: 'write',
        requiresConfirmation: true,
        parameters: {
            type: 'object',
            properties: {},
            additionalProperties: false,
        },
        prepareConfirmation(_input, ctx) {
            return {
                summary: '刷新配置',
                diff: [
                    '- 当前内存中的规则和 Mock 配置',
                    '+ 从本地配置文件重新加载规则和 Mock 配置',
                ].join('\n'),
                preview: {
                    mocksPath: ctx.serverContext.getMockFilePath(),
                },
                input: {},
            }
        },
        execute(_input, ctx) {
            return refreshConfig(ctx.serverContext)
        },
    }
}

function createConfigDoctorTool(): AgentTool {
    return {
        name: 'config_doctor',
        description: '运行配置文件健康检查，查看规则、Mock、插件等配置状态。',
        risk: 'read',
        requiresConfirmation: false,
        parameters: {
            type: 'object',
            properties: {},
            additionalProperties: false,
        },
        execute(_input, ctx) {
            return ctx.serverContext.performConfigDiagnostics()
        },
    }
}

export function createSystemTools(): AgentTool[] {
    return [
        createPluginListTool(),
        createPluginHealthTool(),
        createPluginToggleTool(),
        createPluginReloadTool(),
        createPipelineStatusTool(),
        createPipelineShadowStatsResetTool(),
        createPipelineModeSetTool(),
        createConfigRefreshTool(),
        createConfigDoctorTool(),
    ]
}
