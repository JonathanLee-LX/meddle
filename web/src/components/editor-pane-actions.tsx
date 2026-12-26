import { useContext, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { EditorPaneActionsContext } from './editor-pane-actions-context'

/**
 * Page editors render their actions into the pane title bar.
 * Sheets omit the provider and keep the actions in the footer.
 */
export function EditorPaneActionsProvider({
  host,
  registerDismiss,
  children,
}: {
  host: HTMLElement | null
  registerDismiss?: (dismiss: (() => void) | null) => void
  children: ReactNode
}) {
  return (
    <EditorPaneActionsContext.Provider value={{ host, registerDismiss }}>
      {children}
    </EditorPaneActionsContext.Provider>
  )
}

export function EditorPaneActions({
  children,
  className,
}: {
  children: ReactNode
  className: string
}) {
  const ctx = useContext(EditorPaneActionsContext)
  if (ctx) {
    if (!ctx.host) return null
    return createPortal(<>{children}</>, ctx.host)
  }

  return <div className={className}>{children}</div>
}
