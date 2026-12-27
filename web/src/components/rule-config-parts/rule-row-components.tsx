import { memo, useCallback, useState } from 'react'
import { ArrowUpToLine, GripVertical, MoreHorizontal, Trash2 } from 'lucide-react'
import { DndContext, closestCenter, type DragEndEvent, type useSensors } from '@dnd-kit/core'
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { Checkbox } from '@/components/ui/checkbox'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { TableCell, TableHead, TableRow } from '@/components/ui/table'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { IconButton } from '@/components/icon-button'
import { useMenuTriggerTooltip } from '@/hooks/use-menu-trigger-tooltip'
import { cn } from '@/lib/utils'
import type { RuleItem } from '@/types'
import {
  LOCKED_CONTROL_CLASS,
  LOCKED_INPUT_CLASS,
  RULE_FIELD_MIN_CLASS,
  RULE_ROW_HIGHLIGHT_CLASS,
  RULESET_LOCKED_HINT,
  parseExclusionsInput,
} from './rule-config-helpers'

/**
 * Greyed control of a locked ruleset: it keeps focus (aria-disabled, not
 * disabled) and explains itself on hover / keyboard focus.
 */
export function LockedHint({ locked, children }: { locked: boolean; children: React.ReactElement }) {
  if (!locked) return children
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent>{RULESET_LOCKED_HINT}</TooltipContent>
    </Tooltip>
  )
}

export interface SortableRuleRowProps {
  id: string
  item: RuleItem
  highlighted: boolean
  highlightRef: React.RefObject<HTMLTableRowElement | null>
  onToggle: () => void
  onUpdateRule: (field: 'rule' | 'target' | 'exclusions', value: string | string[]) => void
  onDelete: () => void
  onMoveToTop: () => void
  /** Issue #137: the ruleset is read-only; every control is greyed and inert. */
  locked?: boolean
  /** Stacked card: pattern, exclusion, and target fit without a horizontal scroller. */
  compact?: boolean
}

interface ExclusionsInputProps {
  exclusions: string[]
  onCommit: (value: string[]) => void
  locked?: boolean
  /** Overrides the wide-table minimum width (cards pass a fluid width). */
  fieldClassName?: string
  ariaLabel?: string
}

const ExclusionsInput = memo(function ExclusionsInput({ exclusions, onCommit, locked = false, fieldClassName, ariaLabel }: ExclusionsInputProps) {
  const [draft, setDraft] = useState(exclusions.join(' '))

  const commitDraft = useCallback(() => {
    onCommit(parseExclusionsInput(draft))
  }, [draft, onCommit])

  return (
    <LockedHint locked={locked}>
      <Input
        value={draft}
        readOnly={locked}
        aria-label={ariaLabel}
        onChange={(e) => {
          if (!locked) setDraft(e.target.value)
        }}
        onBlur={locked ? undefined : commitDraft}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !locked) {
            commitDraft()
          }
        }}
        placeholder="!/api !/ws"
        className={`${locked ? LOCKED_INPUT_CLASS : 'h-8'} ${fieldClassName ?? RULE_FIELD_MIN_CLASS}`}
      />
    </LockedHint>
  )
})

/**
 * Shared cells of a rule row. In a read-only ruleset the switch / delete /
 * move-to-top are aria-disabled (still focusable, handlers no-op) and the
 * inputs are read-only: rule text stays at full opacity and stays selectable.
 */
function RuleRowCells({
  item,
  locked,
  onToggle,
  onUpdateRule,
  onCommitExclusions,
  onDelete,
  onMoveToTop,
}: {
  item: RuleItem
  locked: boolean
  onToggle: () => void
  onUpdateRule: (field: 'rule' | 'target') => (e: React.ChangeEvent<HTMLInputElement>) => void
  onCommitExclusions: (value: string[]) => void
  onDelete: () => void
  onMoveToTop: () => void
}) {
  const guard = (fn: () => void) => () => {
    if (!locked) fn()
  }
  return (
    <>
      <TableCell className="w-12">
        <LockedHint locked={locked}>
          <Checkbox
            checked={item.enabled}
            onCheckedChange={guard(onToggle)}
            aria-label={item.enabled ? '禁用规则' : '启用规则'}
            aria-disabled={locked || undefined}
            className={locked ? LOCKED_CONTROL_CLASS : undefined}
          />
        </LockedHint>
      </TableCell>
      <TableCell className={RULE_FIELD_MIN_CLASS}>
        <LockedHint locked={locked}>
          <Input value={item.rule} readOnly={locked} onChange={locked ? undefined : onUpdateRule('rule')} placeholder="example.com" className={`${locked ? LOCKED_INPUT_CLASS : 'h-8'} ${RULE_FIELD_MIN_CLASS}`} />
        </LockedHint>
      </TableCell>
      <TableCell className={RULE_FIELD_MIN_CLASS}>
        <ExclusionsInput key={JSON.stringify(item.exclusions || [])} exclusions={item.exclusions || []} onCommit={onCommitExclusions} locked={locked} />
      </TableCell>
      <TableCell className={RULE_FIELD_MIN_CLASS}>
        <LockedHint locked={locked}>
          <Input value={item.target} readOnly={locked} onChange={locked ? undefined : onUpdateRule('target')} placeholder="127.0.0.1:3000" className={`${locked ? LOCKED_INPUT_CLASS : 'h-8'} ${RULE_FIELD_MIN_CLASS}`} />
        </LockedHint>
      </TableCell>
      <TableCell className="w-24">
        <RuleRowActions locked={locked} onDelete={onDelete} onMoveToTop={onMoveToTop} />
      </TableCell>
    </>
  )
}

function RuleRowActions({
  locked,
  onDelete,
  onMoveToTop,
}: {
  locked: boolean
  onDelete: () => void
  onMoveToTop: () => void
}) {
  const guard = (fn: () => void) => () => {
    if (!locked) fn()
  }
  return (
    <div className="flex gap-1">
      <IconButton
        label="置顶"
        tooltip={locked ? RULESET_LOCKED_HINT : '置顶'}
        variant="ghost"
        size="icon-sm"
        onClick={guard(onMoveToTop)}
        aria-disabled={locked || undefined}
        className={locked ? `text-muted-foreground ${LOCKED_CONTROL_CLASS}` : 'text-muted-foreground hover:text-primary'}
      >
        <ArrowUpToLine />
      </IconButton>
      <IconButton
        label="删除规则"
        tooltip={locked ? RULESET_LOCKED_HINT : '删除规则'}
        variant="ghost"
        size="icon-sm"
        onClick={guard(onDelete)}
        aria-disabled={locked || undefined}
        className={locked ? `text-muted-foreground ${LOCKED_CONTROL_CLASS}` : 'text-muted-foreground hover:text-destructive'}
      >
        <Trash2 />
      </IconButton>
    </div>
  )
}

/** Narrow rows: pattern, exclusion, and target stack, and the actions live in one menu. */
function RuleRowMenu({
  locked,
  ruleLabel,
  onDelete,
  onMoveToTop,
}: {
  locked: boolean
  ruleLabel: string
  onDelete: () => void
  onMoveToTop: () => void
}) {
  const { menuOpen, tooltipOpen, onMenuOpenChange, onTooltipOpenChange } = useMenuTriggerTooltip()
  const guard = (fn: () => void) => () => {
    if (!locked) fn()
  }
  const name = ruleLabel ? `更多操作 ${ruleLabel}` : '更多操作'
  return (
    <DropdownMenu open={menuOpen} onOpenChange={onMenuOpenChange}>
      <DropdownMenuTrigger asChild>
        <IconButton
          label={name}
          tooltip={locked ? RULESET_LOCKED_HINT : '更多操作'}
          tooltipOpen={tooltipOpen}
          onTooltipOpenChange={onTooltipOpenChange}
          variant="ghost"
          size="icon-sm"
          aria-disabled={locked || undefined}
          className={locked ? `shrink-0 ${LOCKED_CONTROL_CLASS}` : 'shrink-0 text-muted-foreground'}
        >
          <MoreHorizontal />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem disabled={locked} onSelect={guard(onMoveToTop)}>
          <ArrowUpToLine />
          置顶
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={locked}
          onSelect={guard(onDelete)}
          className="text-destructive focus:text-destructive"
        >
          <Trash2 />
          删除规则
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function RuleCard({
  item,
  locked,
  highlighted,
  drag,
  onToggle,
  onUpdateRule,
  onCommitExclusions,
  onDelete,
  onMoveToTop,
  setNodeRef,
  style,
}: {
  item: RuleItem
  locked: boolean
  highlighted: boolean
  drag?: React.ReactNode
  onToggle: () => void
  onUpdateRule: (field: 'rule' | 'target') => (e: React.ChangeEvent<HTMLInputElement>) => void
  onCommitExclusions: (value: string[]) => void
  onDelete: () => void
  onMoveToTop: () => void
  setNodeRef?: (node: HTMLDivElement | null) => void
  style?: React.CSSProperties
}) {
  const guard = (fn: () => void) => () => {
    if (!locked) fn()
  }
  return (
    <div
      ref={setNodeRef}
      style={style}
      data-testid="rule-card"
      className={cn(
        'min-w-0 rounded-md border bg-card p-[var(--ui-field-gap)]',
        highlighted && RULE_ROW_HIGHLIGHT_CLASS,
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        {drag}
        <LockedHint locked={locked}>
          <Checkbox
            checked={item.enabled}
            onCheckedChange={guard(onToggle)}
            aria-label={item.enabled ? '禁用规则' : '启用规则'}
            aria-disabled={locked || undefined}
            className={cn('shrink-0', locked && LOCKED_CONTROL_CLASS)}
          />
        </LockedHint>
        <LockedHint locked={locked}>
          <Input
            value={item.rule}
            readOnly={locked}
            aria-label="规则"
            onChange={locked ? undefined : onUpdateRule('rule')}
            placeholder="example.com"
            className={cn('h-8 min-w-0 flex-1', locked && LOCKED_INPUT_CLASS)}
          />
        </LockedHint>
        <RuleRowMenu locked={locked} ruleLabel={item.rule} onDelete={onDelete} onMoveToTop={onMoveToTop} />
      </div>
      <div className="mt-2 grid min-w-0 gap-2">
        <div className="min-w-0">
          <div className="mb-1 text-xs text-muted-foreground">排除</div>
          <ExclusionsInput
            key={JSON.stringify(item.exclusions || [])}
            exclusions={item.exclusions || []}
            onCommit={onCommitExclusions}
            locked={locked}
            ariaLabel="排除"
            fieldClassName="w-full min-w-0"
          />
        </div>
        <div className="min-w-0">
          <div className="mb-1 text-xs text-muted-foreground">目标</div>
          <LockedHint locked={locked}>
            <Input
              value={item.target}
              readOnly={locked}
              aria-label="目标"
              onChange={locked ? undefined : onUpdateRule('target')}
              placeholder="127.0.0.1:3000"
              className={cn('h-8 w-full min-w-0', locked && LOCKED_INPUT_CLASS)}
            />
          </LockedHint>
        </div>
      </div>
    </div>
  )
}

export const SortableRuleRow = memo(
  function SortableRuleRow({ id, item, highlighted, highlightRef, onToggle, onUpdateRule, onDelete, onMoveToTop, locked = false, compact = false }: SortableRuleRowProps) {
    const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id, disabled: locked })

    const style: React.CSSProperties = {
      transform: CSS.Transform.toString(transform),
      transition,
      opacity: isDragging ? 0.85 : 1,
      position: 'relative',
      zIndex: isDragging ? 1 : undefined,
    }

    const handleToggle = useCallback(() => onToggle(), [onToggle])
    const handleUpdateRule = useCallback(
      (field: 'rule' | 'target') => (e: React.ChangeEvent<HTMLInputElement>) => {
        onUpdateRule(field, e.target.value)
      },
      [onUpdateRule],
    )
    const handleCommitExclusions = useCallback(
      (value: string[]) => {
        onUpdateRule('exclusions', value)
      },
      [onUpdateRule],
    )
    const handleDelete = useCallback(() => onDelete(), [onDelete])
    const handleMoveToTop = useCallback(() => onMoveToTop(), [onMoveToTop])
    const setRowRef = useCallback(
      (node: HTMLElement | null) => {
        setNodeRef(node)
        if (highlighted && highlightRef) {
          highlightRef.current = node as HTMLTableRowElement | null
        }
      },
      [highlightRef, highlighted, setNodeRef],
    )

    if (compact) {
      return (
        <RuleCard
          item={item}
          locked={locked}
          highlighted={highlighted}
          onToggle={handleToggle}
          onUpdateRule={handleUpdateRule}
          onCommitExclusions={handleCommitExclusions}
          onDelete={handleDelete}
          onMoveToTop={handleMoveToTop}
          setNodeRef={setRowRef}
          style={style}
          drag={
            locked ? (
              <span className="w-4 shrink-0" data-slot="rule-row-drag-handle" aria-hidden="true" />
            ) : (
              <span
                className="shrink-0 cursor-grab text-muted-foreground active:cursor-grabbing"
                data-slot="rule-row-drag-handle"
                {...attributes}
                {...listeners}
                aria-label="拖拽排序"
              >
                <GripVertical className="h-4 w-4" />
              </span>
            )
          }
        />
      )
    }

    return (
      <TableRow
        ref={setRowRef}
        style={style}
        className={highlighted ? `group ${RULE_ROW_HIGHLIGHT_CLASS}` : 'group'}
        data-dragging={isDragging ? 'true' : undefined}
      >
        {locked ? (
          <TableCell className="w-8" data-slot="rule-row-drag-handle" aria-hidden="true" />
        ) : (
          <TableCell
            className="w-8 cursor-grab active:cursor-grabbing"
            data-slot="rule-row-drag-handle"
            {...attributes}
            {...listeners}
            aria-label="拖拽排序"
          >
            <GripVertical className="h-4 w-4 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-data-[dragging=true]:opacity-100" />
          </TableCell>
        )}
        <RuleRowCells
          item={item}
          locked={locked}
          onToggle={handleToggle}
          onUpdateRule={handleUpdateRule}
          onCommitExclusions={handleCommitExclusions}
          onDelete={handleDelete}
          onMoveToTop={handleMoveToTop}
        />
      </TableRow>
    )
  },
  (prevProps, nextProps) => {
    return (
      prevProps.item === nextProps.item &&
      prevProps.highlighted === nextProps.highlighted &&
      prevProps.id === nextProps.id &&
      prevProps.locked === nextProps.locked &&
      prevProps.compact === nextProps.compact
    )
  },
)

export interface FilteredRuleRowProps {
  item: RuleItem
  highlighted: boolean
  highlightRef: React.RefObject<HTMLTableRowElement | null>
  onToggle: () => void
  onUpdateRule: (field: 'rule' | 'target' | 'exclusions', value: string | string[]) => void
  onDelete: () => void
  onMoveToTop: () => void
  locked?: boolean
  compact?: boolean
}

export const FilteredRuleRow = memo(
  function FilteredRuleRow({ item, highlighted, highlightRef, onToggle, onUpdateRule, onDelete, onMoveToTop, locked = false, compact = false }: FilteredRuleRowProps) {
    const handleToggle = useCallback(() => onToggle(), [onToggle])
    const handleUpdateRule = useCallback(
      (field: 'rule' | 'target') => (e: React.ChangeEvent<HTMLInputElement>) => {
        onUpdateRule(field, e.target.value)
      },
      [onUpdateRule],
    )
    const handleCommitExclusions = useCallback(
      (value: string[]) => {
        onUpdateRule('exclusions', value)
      },
      [onUpdateRule],
    )
    const handleDelete = useCallback(() => onDelete(), [onDelete])
    const handleMoveToTop = useCallback(() => onMoveToTop(), [onMoveToTop])

    if (compact) {
      return (
        <RuleCard
          item={item}
          locked={locked}
          highlighted={highlighted}
          onToggle={handleToggle}
          onUpdateRule={handleUpdateRule}
          onCommitExclusions={handleCommitExclusions}
          onDelete={handleDelete}
          onMoveToTop={handleMoveToTop}
          setNodeRef={(node) => {
            if (highlighted && highlightRef) highlightRef.current = node as HTMLTableRowElement | null
          }}
        />
      )
    }

    return (
      <TableRow ref={highlighted ? highlightRef : undefined} className={highlighted ? RULE_ROW_HIGHLIGHT_CLASS : undefined}>
        <RuleRowCells
          item={item}
          locked={locked}
          onToggle={handleToggle}
          onUpdateRule={handleUpdateRule}
          onCommitExclusions={handleCommitExclusions}
          onDelete={handleDelete}
          onMoveToTop={handleMoveToTop}
        />
      </TableRow>
    )
  },
  (prevProps, nextProps) =>
    prevProps.item === nextProps.item &&
    prevProps.highlighted === nextProps.highlighted &&
    prevProps.locked === nextProps.locked &&
    prevProps.compact === nextProps.compact,
)

export function RuleTableColGroup({ showDragColumn }: { showDragColumn: boolean }) {
  if (showDragColumn) {
    return (
      <colgroup>
        <col style={{ width: '2rem' }} />
        <col style={{ width: '3rem' }} />
        <col />
        <col />
        <col />
        <col style={{ width: '6rem' }} />
      </colgroup>
    )
  }

  return (
    <colgroup>
      <col style={{ width: '3rem' }} />
      <col />
      <col />
      <col />
      <col style={{ width: '6rem' }} />
    </colgroup>
  )
}

export function RuleTableHeaderCells({ showDragColumn }: { showDragColumn: boolean }) {
  return (
    <TableRow>
      {showDragColumn && <TableHead className="w-8" />}
      <TableHead className="w-12">启用</TableHead>
      <TableHead>规则</TableHead>
      <TableHead>排除</TableHead>
      <TableHead>目标</TableHead>
      <TableHead className="w-24">操作</TableHead>
    </TableRow>
  )
}

export function RuleCardStack({
  activeFileName,
  rules,
  filteredRules,
  sortableRuleRows,
  sensors,
  highlightIndex,
  highlightRowRef,
  ruleFilter,
  targetFilter,
  locked,
  onDragEnd,
  onToggle,
  onUpdate,
  onDelete,
  onMoveToTop,
}: {
  activeFileName: string | null
  rules: RuleItem[]
  filteredRules: { item: RuleItem; index: number }[]
  sortableRuleRows: { item: RuleItem; index: number; id: string }[]
  sensors: ReturnType<typeof useSensors>
  highlightIndex: number | null
  highlightRowRef: React.RefObject<HTMLTableRowElement | null>
  ruleFilter: string
  targetFilter: string
  locked: boolean
  onDragEnd: (event: DragEndEvent) => void
  onToggle: (index: number) => () => void
  onUpdate: (index: number) => (field: 'rule' | 'target' | 'exclusions', value: string | string[]) => void
  onDelete: (index: number) => () => void
  onMoveToTop: (index: number) => () => void
}) {
  if (!activeFileName) {
    return <div className="px-3 py-8 text-center text-sm text-muted-foreground">请选择或创建一个规则文件</div>
  }
  if (rules.length === 0) {
    return <div className="px-3 py-8 text-center text-sm text-muted-foreground">{'暂无规则，点击"添加规则"开始配置'}</div>
  }
  if (filteredRules.length === 0) {
    return <div className="px-3 py-8 text-center text-sm text-muted-foreground">没有匹配的规则，请调整筛选条件</div>
  }

  if (ruleFilter || targetFilter) {
    return (
      <div className="flex min-w-0 flex-col gap-[var(--ui-field-gap)] p-[var(--ui-section-gap)]">
        {filteredRules.map(({ item, index }) => (
          <FilteredRuleRow
            key={index}
            compact
            item={item}
            highlighted={highlightIndex === index}
            highlightRef={highlightRowRef}
            onToggle={onToggle(index)}
            onUpdateRule={onUpdate(index)}
            onDelete={onDelete(index)}
            onMoveToTop={onMoveToTop(index)}
            locked={locked}
          />
        ))}
      </div>
    )
  }

  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
      <SortableContext items={sortableRuleRows.map((row) => row.id)} strategy={verticalListSortingStrategy}>
        <div className="flex min-w-0 flex-col gap-[var(--ui-field-gap)] p-[var(--ui-section-gap)]">
          {sortableRuleRows.map(({ item, index, id }) => (
            <SortableRuleRow
              key={id}
              compact
              id={id}
              item={item}
              highlighted={highlightIndex === index}
              highlightRef={highlightRowRef}
              onToggle={onToggle(index)}
              onUpdateRule={onUpdate(index)}
              onDelete={onDelete(index)}
              onMoveToTop={onMoveToTop(index)}
              locked={locked}
            />
          ))}
        </div>
      </SortableContext>
    </DndContext>
  )
}
