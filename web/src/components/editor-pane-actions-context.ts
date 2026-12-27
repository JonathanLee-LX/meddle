import { createContext, useContext, useEffect, useRef } from 'react'

export type EditorPaneActionsContextValue = {
  host: HTMLElement | null
  registerDismiss?: (dismiss: (() => void) | null) => void
}

export const EditorPaneActionsContext = createContext<EditorPaneActionsContextValue | null>(null)

export function useInEditorPane() {
  return useContext(EditorPaneActionsContext) !== null
}

/** Lets the pane「取消」run the editor's own close handler, including unsaved checks. */
export function useEditorPaneDismiss(dismiss: () => void) {
  const registerDismiss = useContext(EditorPaneActionsContext)?.registerDismiss
  const dismissRef = useRef(dismiss)

  useEffect(() => {
    dismissRef.current = dismiss
  }, [dismiss])

  useEffect(() => {
    if (!registerDismiss) return
    registerDismiss(() => dismissRef.current())
    return () => registerDismiss(null)
  }, [registerDismiss])
}
