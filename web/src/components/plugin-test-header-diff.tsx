import { Badge } from '@/components/ui/badge'
import type { DiffViewMode } from './body-diff-view'
import { buildHeaderDiffRows, getHeaderCellClassName } from './plugin-test-types'

export function HeaderDiffView({
  original,
  modified,
  mode = 'split',
}: {
  original: Record<string, unknown> | undefined
  modified: Record<string, unknown> | undefined
  mode?: DiffViewMode
}) {
  const rows = buildHeaderDiffRows(original, modified)

  if (mode === 'inline') {
    return (
      <div className="bg-muted/50 rounded-md p-2 text-xs font-mono max-h-[220px] overflow-auto space-y-1">
        {rows.map((row) => (
          <div
            key={row.key}
            className={`rounded-md border px-2 py-1.5 ${
              row.status === 'unchanged'
                ? 'border-transparent'
                : row.status === 'changed'
                  ? 'border-orange-300 bg-orange-500/10'
                  : row.status === 'added'
                    ? 'border-green-300 bg-green-500/10'
                    : 'border-red-300 bg-red-500/10'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">{row.displayKey}</span>
              <Badge variant="outline" className="h-5 px-1.5 text-[calc(10/14*1rem)] font-normal">
                {row.status === 'unchanged'
                  ? '未变'
                  : row.status === 'changed'
                    ? '修改'
                    : row.status === 'added'
                      ? '新增'
                      : '删除'}
              </Badge>
            </div>
            {row.status === 'changed' && (
              <div className="mt-1 space-y-1">
                <div className="text-red-700 dark:text-red-300">
                  <span className="mr-1">-</span>
                  {row.originalValue || <span className="text-muted-foreground italic">(无)</span>}
                </div>
                <div className="text-green-700 dark:text-green-300">
                  <span className="mr-1">+</span>
                  {row.modifiedValue || <span className="text-muted-foreground italic">(无)</span>}
                </div>
              </div>
            )}
            {row.status === 'added' && (
              <div className="mt-1 text-green-700 dark:text-green-300">
                <span className="mr-1">+</span>
                {row.modifiedValue || <span className="text-muted-foreground italic">(无)</span>}
              </div>
            )}
            {row.status === 'removed' && (
              <div className="mt-1 text-red-700 dark:text-red-300">
                <span className="mr-1">-</span>
                {row.originalValue || <span className="text-muted-foreground italic">(无)</span>}
              </div>
            )}
            {row.status === 'unchanged' && (
              <div className="mt-1">
                {row.modifiedValue || row.originalValue || <span className="text-muted-foreground italic">(无)</span>}
              </div>
            )}
          </div>
        ))}
      </div>
    )
  }

  return (
    <div className="grid grid-cols-2 gap-2">
      <div>
        <div className="text-[10px] text-muted-foreground mb-0.5">原始</div>
        <div className="bg-muted/50 rounded-md p-2 text-xs font-mono max-h-[220px] overflow-auto space-y-1">
          {rows.map((row) => (
            <div key={`original-${row.key}`} className={getHeaderCellClassName(row.status, 'original')}>
              <span className="text-muted-foreground">{row.displayKey}:</span>{' '}
              {row.originalValue || <span className="text-muted-foreground italic">(无)</span>}
            </div>
          ))}
        </div>
      </div>
      <div>
        <div className="text-[10px] text-muted-foreground mb-0.5">修改后</div>
        <div className="bg-muted/50 rounded-md p-2 text-xs font-mono max-h-[220px] overflow-auto space-y-1">
          {rows.map((row) => (
            <div key={`modified-${row.key}`} className={getHeaderCellClassName(row.status, 'modified')}>
              <span className="text-muted-foreground">{row.displayKey}:</span>{' '}
              {row.modifiedValue || <span className="text-muted-foreground italic">(无)</span>}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
