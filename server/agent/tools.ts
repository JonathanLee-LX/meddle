import type { AgentToolDefinition } from './types'
import { createLogTools } from './tool-modules/log-tools'
import { createMockTools } from './tool-modules/mock-tools'
import { createRouteTools } from './tool-modules/route-tools'
import type { ToolRegistry } from './tool-modules/shared'
import { createSystemTools } from './tool-modules/system-tools'

export function createAgentTools(): ToolRegistry {
    const tools = [
        ...createRouteTools(),
        ...createMockTools(),
        ...createLogTools(),
        ...createSystemTools(),
    ]
    return new Map(tools.map((tool) => [tool.name, tool]))
}

export function toToolDefinitions(tools: ToolRegistry): AgentToolDefinition[] {
    return Array.from(tools.values()).map((tool) => ({
        type: 'function',
        function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
        },
    }))
}

export function describeAgentTools(tools: ToolRegistry) {
    return Array.from(tools.values()).map((tool) => ({
        name: tool.name,
        description: tool.description,
        risk: tool.risk,
        requiresConfirmation: tool.requiresConfirmation,
        parameters: tool.parameters,
    }))
}
