import { GripVertical, Lock, LockOpen, ToggleLeft, ToggleRight, X } from 'lucide-react'
import { useSortable } from '@dnd-kit/sortable'
import { Badge } from '@/components/ui/badge'
import { TabsTrigger } from '@/components/ui/tabs'
import { listDragTransformStyle } from '@/lib/rule-tab-dnd'
import { cn } from '@/lib/utils'
import type { RuleFile } from '@/types'
import {
  LOCKED_SWITCH_ON_CLASS,
  OPEN_LOCK_VISIBILITY_CLASS,
  RULESET_LOCKED_HINT,
} from './rule-config-helpers'

export interface SortableRuleFileTabProps {
  file: RuleFile
  canDelete: boolean
  renamingFileName: string | null
  renameDraft: string
  setRenameDraft: (value: string) => void
  setRenameError: (value: string | null) => void
  beginRename: (name: string) => void
  cancelRename: () => void
  commitRename: () => void
  toggleRuleFile: (name: string, enabled: boolean) => Promise<boolean>
  onDelete: (name: string) => void
  dragDisabled: boolean
  /** Issue #137: effective (optimistic) lock state of this ruleset. */
  readonly: boolean
  onToggleReadonly?: (name: string, readonly: boolean) => void
}

export function SortableRuleFileTab({
  file,
  canDelete,
  renamingFileName,
  renameDraft,
  setRenameDraft,
  setRenameError,
  beginRename,
  cancelRename,
  commitRename,
  toggleRuleFile,
  onDelete,
  dragDisabled,
  readonly,
  onToggleReadonly,
}: SortableRuleFileTabProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: file.name,
    disabled: dragDisabled,
  })

  // Translate-only + y locked: avoids scale jitter and vertical strip growth while dragging.
  const style: React.CSSProperties = {
    transform: listDragTransformStyle(transform),
    transition: isDragging ? undefined : transition,
    // Only while dragging: an inline opacity would override the disabled-row fade class.
    opacity: isDragging ? 0.85 : undefined,
    position: 'relative',
    zIndex: isDragging ? 1 : undefined,
    borderLeftWidth: 0,
    borderRightWidth: 0,
  }

  return (
    <TabsTrigger
      ref={setNodeRef}
      style={style}
      value={file.name}
      className="group relative h-auto w-full min-w-0 flex-none justify-start gap-2 rounded-none data-[ruleset-enabled=false]:data-[readonly=false]:opacity-60 border-x-0 border-b border-border/40 px-3 py-2 text-sm font-medium shadow-none hover:bg-accent/60 after:hidden group-data-[variant=line]/tabs-list:data-[state=active]:border-x-0 group-data-[variant=line]/tabs-list:data-[state=active]:border-b group-data-[variant=line]/tabs-list:data-[state=active]:border-border/40 group-data-[variant=line]/tabs-list:data-[state=active]:bg-accent group-data-[variant=line]/tabs-list:data-[state=active]:text-accent-foreground group-data-[variant=line]/tabs-list:data-[state=active]:shadow-none group-data-[variant=line]/tabs-list:data-[state=active]:after:opacity-0 dark:group-data-[variant=line]/tabs-list:data-[state=active]:border-x-0 dark:group-data-[variant=line]/tabs-list:data-[state=active]:border-border/40"
      data-dragging={isDragging ? 'true' : undefined}
      data-readonly={readonly ? 'true' : 'false'}
      data-ruleset-enabled={file.enabled ? 'true' : 'false'}
    >
      {!dragDisabled && (
        <span
          className="shrink-0 cursor-grab touch-none text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-data-[dragging=true]:opacity-100 active:cursor-grabbing"
          title="拖拽排序"
          data-slot="rule-file-tab-drag-handle"
          {...attributes}
          {...listeners}
          aria-label={`拖拽排序 ${file.name}`}
        >
          <GripVertical className="size-3.5" />
        </span>
      )}
      <span
        role="button"
        tabIndex={0}
        data-slot="rule-file-switch"
        aria-label={file.enabled ? `禁用规则集 ${file.name}` : `启用规则集 ${file.name}`}
        aria-disabled={readonly || undefined}
        className={readonly ? 'shrink-0 cursor-not-allowed' : 'shrink-0'}
        onClick={(e) => {
          e.stopPropagation()
          if (readonly) return
          void toggleRuleFile(file.name, !file.enabled)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            event.stopPropagation()
            if (readonly) return
            void toggleRuleFile(file.name, !file.enabled)
          }
        }}
        onPointerDown={(event) => event.stopPropagation()}
        title={readonly ? RULESET_LOCKED_HINT : file.enabled ? '点击禁用路由' : '点击启用路由'}
      >
        {file.enabled ? (
          <ToggleRight className={readonly ? LOCKED_SWITCH_ON_CLASS : 'size-4 text-primary'} />
        ) : (
          <ToggleLeft className="size-4 text-muted-foreground" />
        )}
      </span>
      {onToggleReadonly && (
        <span
          role="button"
          tabIndex={0}
          data-slot="rule-file-lock"
          aria-pressed={readonly}
          aria-label={readonly ? '解锁规则集' : '锁定规则集'}
          title={readonly ? '解锁规则集' : '锁定规则集'}
          className={cn(
            'inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground outline-none transition-opacity hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50',
            readonly ? 'opacity-100' : OPEN_LOCK_VISIBILITY_CLASS,
          )}
          onClick={(event) => {
            event.stopPropagation()
            onToggleReadonly(file.name, !readonly)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              event.stopPropagation()
              onToggleReadonly(file.name, !readonly)
            }
          }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          {readonly ? <Lock className="size-4" aria-hidden="true" /> : <LockOpen className="size-4" aria-hidden="true" />}
        </span>
      )}
      {renamingFileName === file.name ? (
        <input
          value={renameDraft}
          onChange={(event) => {
            setRenameDraft(event.target.value)
            setRenameError(null)
          }}
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          onPointerDown={(event) => event.stopPropagation()}
          onFocus={(event) => event.currentTarget.select()}
          onBlur={() => void commitRename()}
          onKeyDown={(event) => {
            event.stopPropagation()
            if (event.key === 'Enter') {
              event.preventDefault()
              void commitRename()
            } else if (event.key === 'Escape') {
              event.preventDefault()
              cancelRename()
            }
          }}
          className="h-6 min-w-0 flex-1 rounded border bg-background px-1.5 text-sm text-foreground outline-none focus:border-ring focus:ring-2 focus:ring-ring/30"
          aria-label={`重命名规则文件 ${file.name}`}
          autoFocus
        />
      ) : (
        <span
          className={cn(
            'min-w-0 flex-1 truncate text-left',
            // Grey name marks a locked row; once selected it goes back to full
            // foreground so it keeps >= 4.5:1 on the accent highlight.
            readonly && 'text-muted-foreground group-data-[state=active]:text-foreground cursor-not-allowed',
          )}
          data-slot="rule-file-name"
          // Issue #143: renaming a locked ruleset is not allowed; unlock it first.
          aria-disabled={readonly || undefined}
          onDoubleClick={(event) => {
            event.stopPropagation()
            if (readonly) return
            beginRename(file.name)
          }}
          title={readonly ? RULESET_LOCKED_HINT : '双击重命名'}
        >
          {file.name}
        </span>
      )}
      <Badge variant="outline" className="px-1.5 py-0 text-[calc(10/14*1rem)] font-normal text-muted-foreground">
        {file.ruleCount}
      </Badge>
      {canDelete && (
        <span
          role="button"
          tabIndex={0}
          aria-label={`删除规则文件 ${file.name}`}
          aria-disabled={readonly || undefined}
          className={cn(
            'opacity-0 group-hover:opacity-100 transition-opacity text-muted-foreground',
            readonly ? 'cursor-not-allowed group-hover:opacity-50' : 'hover:text-destructive',
          )}
          onClick={(e) => {
            e.stopPropagation()
            if (readonly) return
            onDelete(file.name)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              event.stopPropagation()
              if (readonly) return
              onDelete(file.name)
            }
          }}
          onPointerDown={(event) => event.stopPropagation()}
          title={readonly ? RULESET_LOCKED_HINT : '删除规则文件'}
        >
          <X className="size-3" />
        </span>
      )}
    </TabsTrigger>
  )
}
