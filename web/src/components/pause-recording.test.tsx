import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import App from '@/App'
import { SaveShortcutProvider } from '@/components/save-shortcut/save-shortcut-provider'
import { ThemeProvider } from '@/components/theme-provider'

const INITIAL_LOG = {
  id: 1,
  method: 'GET',
  source: 'https://example.com/first',
  target: 'https://example.com/first',
  time: '12:00:00',
  statusCode: 200,
  clientIp: '127.0.0.1',
  clientType: 'local',
}

type WsListener = (event: { data: string }) => void

let latestListeners: WsListener[] = []

class FakeWebSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  readyState = FakeWebSocket.OPEN
  url: string
  listeners: Record<string, WsListener[]> = {}
  constructor(url: string) {
    this.url = url
    latestListeners = []
  }
  addEventListener(type: string, cb: WsListener) {
    this.listeners[type] = this.listeners[type] || []
    this.listeners[type].push(cb)
    if (type === 'message') {
      latestListeners.push(cb)
    }
  }
  removeEventListener() {}
  close() {
    this.readyState = FakeWebSocket.CLOSED
  }
  send() {}
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function renderApp() {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia
  Element.prototype.hasPointerCapture ??= () => false
  Element.prototype.releasePointerCapture ??= () => {}
  Element.prototype.scrollIntoView ??= () => {}
  vi.stubGlobal('WebSocket', FakeWebSocket)
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/logs')) return jsonResponse([INITIAL_LOG])
    if (url.includes('/api/settings')) {
      return jsonResponse({
        theme: 'light',
        accentColor: 'auto',
        fontSize: '100',
        mocksFilePath: '',
        clientAliases: {},
        aiConfig: { enabled: false, provider: 'openai', apiKey: '', baseUrl: '', model: '', models: [] },
      })
    }
    if (url.includes('/api/plugins')) return jsonResponse({ mode: 'off', plugins: [] })
    if (url.includes('/api/mocks')) return jsonResponse([])
    if (url.includes('/api/ping')) return jsonResponse({ ok: true })
    return jsonResponse({})
  }))

  render(
    <ThemeProvider defaultTheme="light">
      <SaveShortcutProvider>
        <MemoryRouter initialEntries={['/logs']}>
          <App />
        </MemoryRouter>
      </SaveShortcutProvider>
    </ThemeProvider>,
  )
}

function emitRecord(record: typeof INITIAL_LOG) {
  for (const listener of latestListeners) {
    listener({ data: JSON.stringify(record) })
  }
}

afterEach(() => {
  latestListeners = []
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('traffic log pause recording', () => {
  it('freezes the displayed list while paused and catches up on resume', async () => {
    const user = userEvent.setup()
    renderApp()

    expect(await screen.findByText('1 条')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '暂停记录' }))
    expect(screen.getByRole('button', { name: '恢复记录' })).toBeInTheDocument()

    act(() => {
      emitRecord({ ...INITIAL_LOG, id: 2, source: 'https://example.com/second', target: 'https://example.com/second' })
    })
    await new Promise((resolve) => setTimeout(resolve, 180))
    expect(screen.getByText('1 条')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '恢复记录' }))
    await waitFor(() => expect(screen.getByText('2 条')).toBeInTheDocument())
  })
})
