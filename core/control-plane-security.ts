export interface ControlPlaneAccessDecision {
    allowed: boolean
    reason?: string
}

export interface ControlPlaneAccessOptions {
    publicUrl?: string | null
}

function firstHeaderValue(
    headers: Record<string, string | string[] | undefined>,
    name: string,
): string {
    const raw = headers[name] ?? headers[name.toLowerCase()]
    if (Array.isArray(raw)) return (raw[0] || '').trim()
    return typeof raw === 'string' ? raw.trim() : ''
}

function parseOrigin(raw: string | null | undefined): string | null {
    if (!raw || !raw.trim()) return null
    try {
        const url = new URL(raw.trim())
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
        return url.origin.toLowerCase()
    } catch {
        return null
    }
}

/**
 * Guard control-plane REST API and `/ws` upgrades against cross-site browser
 * requests (CSRF / CSWSH) while continuing to allow headerless CLI / MCP / curl
 * requests. Routes that specifically require a browser UI request (such as
 * `/api/ui-token` and `/api/rule-files/:name/readonly`) still apply the
 * stricter `isSameOriginRequest` check on top of this.
 */
export function isAllowedControlPlaneRequest(
    headers: Record<string, string | string[] | undefined>,
    opts: ControlPlaneAccessOptions = {},
): ControlPlaneAccessDecision {
    const secFetchSite = firstHeaderValue(headers, 'sec-fetch-site').toLowerCase()
    const origin = firstHeaderValue(headers, 'origin')
    const host = firstHeaderValue(headers, 'host').toLowerCase()

    if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
        return { allowed: false, reason: 'cross-site browser request blocked' }
    }

    if (origin) {
        let originUrl: URL
        try {
            originUrl = new URL(origin)
        } catch {
            return { allowed: false, reason: 'invalid Origin header' }
        }
        if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
            return { allowed: false, reason: 'invalid Origin header' }
        }
        if (host && originUrl.host.toLowerCase() === host) {
            return { allowed: true }
        }
        const publicOrigin = parseOrigin(opts.publicUrl ?? process.env.MEDDLE_PUBLIC_URL)
        if (publicOrigin && originUrl.origin.toLowerCase() === publicOrigin) {
            return { allowed: true }
        }
        return { allowed: false, reason: 'cross-origin request blocked' }
    }

    return { allowed: true }
}
