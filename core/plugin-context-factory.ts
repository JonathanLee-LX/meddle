import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter } from 'events';
import {
    PluginManifest,
    PluginContext,
    PluginConfigAPI,
    PluginStoreAPI,
    PluginEventBusAPI,
    Logger
} from './types';
import { resolveMeddleHome } from './meddle-home';
import { createPermissionGuard, parsePermissionMode, type PermissionGuard } from './permission-guard';

function getPluginsDataDir(): string {
    return path.resolve(resolveMeddleHome(), 'plugins-data');
}

// Ensure plugins-data directory exists
function ensurePluginsDir(pluginsDir: string): void {
    if (!fs.existsSync(pluginsDir)) {
        fs.mkdirSync(pluginsDir, { recursive: true });
    }
}

function getDefaultGuard(baseLogger?: Logger): PermissionGuard {
    return createPermissionGuard({
        mode: parsePermissionMode(process.env.MEDDLE_PLUGIN_PERMISSION_MODE),
        logger: baseLogger || console,
    });
}

// Shared event bus instance (global for all plugins)
const globalEventBus = new EventEmitter();

/**
 * Create a plugin-specific logger that prefixes messages with plugin id
 */
export function createPluginLogger(manifest: PluginManifest, baseLogger: Logger = console): Logger {
    const prefix = `[${manifest.id}]`;
    return {
        debug: (...args: any[]) => baseLogger.debug(prefix, ...args),
        log: (...args: any[]) => baseLogger.log(prefix, ...args),
        info: (...args: any[]) => baseLogger.info(prefix, ...args),
        warn: (...args: any[]) => baseLogger.warn(prefix, ...args),
        error: (...args: any[]) => baseLogger.error(prefix, ...args),
    };
}

/**
 * Create a plugin configuration API
 * Config is stored in ~/.meddle/plugins-data/{plugin-id}.json
 */
export function createPluginConfigAPI(manifest: PluginManifest, permissionGuard?: PermissionGuard): PluginConfigAPI {
    const pluginsDir = getPluginsDataDir();
    const guard = permissionGuard || getDefaultGuard();
    ensurePluginsDir(pluginsDir);
    const configPath = path.resolve(pluginsDir, `${manifest.id}.json`);
    let config: Record<string, any> = {};

    // Load existing config
    try {
        if (fs.existsSync(configPath)) {
            const content = fs.readFileSync(configPath, 'utf8');
            config = JSON.parse(content);
        }
    } catch {
        // Ignore parse errors, start with empty config
    }

    const persist = (): void => {
        try {
            ensurePluginsDir(pluginsDir);
            fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
        } catch (err: any) {
            console.error(`[${manifest.id}] Failed to persist config:`, err.message);
        }
    };

    return {
        get<T = unknown>(key: string, fallback?: T): T {
            guard.assertPermission(manifest, 'config:read', 'context.config.get');
            const parts = key.split('.');
            let value: any = config;
            for (const part of parts) {
                if (value == null || typeof value !== 'object') return fallback as T;
                value = value[part];
            }
            return (value ?? fallback) as T;
        },
        set<T = unknown>(key: string, value: T): void {
            guard.assertPermission(manifest, 'config:write', 'context.config.set');
            const parts = key.split('.');
            let obj: any = config;
            for (let i = 0; i < parts.length - 1; i++) {
                const part = parts[i];
                if (obj[part] == null || typeof obj[part] !== 'object') {
                    obj[part] = {};
                }
                obj = obj[part];
            }
            obj[parts[parts.length - 1]] = value;
            persist();
        },
    };
}

/**
 * Create a plugin private storage API
 * Store is stored in ~/.meddle/plugins-data/{plugin-id}.store.json
 */
export function createPluginStoreAPI(manifest: PluginManifest, permissionGuard?: PermissionGuard): PluginStoreAPI {
    const pluginsDir = getPluginsDataDir();
    const guard = permissionGuard || getDefaultGuard();
    ensurePluginsDir(pluginsDir);
    const storePath = path.resolve(pluginsDir, `${manifest.id}.store.json`);
    let store: Record<string, any> = {};

    // Load existing store
    try {
        if (fs.existsSync(storePath)) {
            const content = fs.readFileSync(storePath, 'utf8');
            store = JSON.parse(content);
        }
    } catch {
        // Ignore parse errors, start with empty store
    }

    const persist = (): void => {
        try {
            ensurePluginsDir(pluginsDir);
            fs.writeFileSync(storePath, JSON.stringify(store, null, 2), 'utf8');
        } catch (err: any) {
            console.error(`[${manifest.id}] Failed to persist store:`, err.message);
        }
    };

    return {
        get<T = unknown>(key: string): T | undefined {
            guard.assertPermission(manifest, 'storage:read', 'context.store.get');
            return store[key] as T;
        },
        set<T = unknown>(key: string, value: T): void {
            guard.assertPermission(manifest, 'storage:write', 'context.store.set');
            store[key] = value;
            persist();
        },
        delete(key: string): void {
            guard.assertPermission(manifest, 'storage:write', 'context.store.delete');
            delete store[key];
            persist();
        },
        clear(): void {
            guard.assertPermission(manifest, 'storage:write', 'context.store.clear');
            store = {};
            persist();
        },
    };
}

/**
 * Create a plugin event bus API
 * Uses a global EventEmitter shared across all plugins
 */
export function createPluginEventBusAPI(): PluginEventBusAPI {
    return {
        emit(topic: string, payload: unknown): void {
            globalEventBus.emit(topic, payload);
        },
        on(topic: string, handler: (payload: unknown) => void): () => void {
            globalEventBus.on(topic, handler);
            return () => globalEventBus.off(topic, handler);
        },
        off(topic: string, handler?: (payload: unknown) => void): void {
            if (handler) {
                globalEventBus.off(topic, handler);
            } else {
                globalEventBus.removeAllListeners(topic);
            }
        },
    };
}

/**
 * Create a complete PluginContext for a plugin
 */
export function createPluginContext(
    manifest: PluginManifest,
    baseLogger?: Logger,
    permissionGuard?: PermissionGuard,
): PluginContext {
    const guard = permissionGuard || getDefaultGuard(baseLogger);
    return {
        manifest,
        log: createPluginLogger(manifest, baseLogger || console),
        config: createPluginConfigAPI(manifest, guard),
        store: createPluginStoreAPI(manifest, guard),
        eventBus: createPluginEventBusAPI(),
    };
}

/**
 * Create a context factory function for use in bootstrapPlugins
 */
export function createPluginContextFactory(
    baseLogger?: Logger,
    permissionGuard?: PermissionGuard,
): (manifest: PluginManifest) => PluginContext {
    const guard = permissionGuard || getDefaultGuard(baseLogger);
    return (manifest: PluginManifest) => createPluginContext(manifest, baseLogger, guard);
}