import { useState } from 'react';
import { updateMaterialItem } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import type { ShoppingRow } from '../types';
import { formatMoney } from '../utils/costRollup';
import { formatQuantity, nextRowStatus, rowAssigneeText, sourcesToPatch } from '../utils/shopping';

function formatDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  // Due dates are calendar days stored as UTC midnight; show that day, not the local one.
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

interface ShoppingRowListProps {
  rows: ShoppingRow[];
  showNeededBy?: boolean;
  showStore?: boolean;
  /** Project names by id, to say where a line comes from on the global page. */
  projectNames?: Record<string, { name: string }>;
  /** Names of the people rows are assigned to (the shopping responses' `people`). */
  people?: Record<string, string>;
  onOpenTask?: (taskId: string, path: string[], projectId: string | null) => void;
  /** Called after a tick so the parent can reload the aggregated list. */
  onChanged: () => void;
}

/**
 * Merged shopping rows (project Shopping tab, global Shopping page). Ticking a row patches every
 * source line the user may check, one per-item request each.
 */
export function ShoppingRowList({
  rows,
  showNeededBy = false,
  showStore = false,
  projectNames,
  people,
  onOpenTask,
  onChanged,
}: ShoppingRowListProps) {
  const { user } = useAuth();
  const currentUserId = user?.id;
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const tick = async (row: ShoppingRow) => {
    const status = nextRowStatus(row);
    const sources = sourcesToPatch(row, status);
    if (sources.length === 0) return;
    setBusyKey(row.key);
    setError(null);
    try {
      for (const source of sources) {
        await updateMaterialItem(source.taskId, source.lineId, { status }, source.path);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update item');
    } finally {
      setBusyKey(null);
      onChanged();
    }
  };

  return (
    <div className="shopping-rows">
      {error && <p className="error-banner" role="alert">{error}</p>}
      <ul className="shopping-items">
        {rows.map((row) => {
          const checkable = row.sources.some((source) => source.canCheck);
          const quantity = formatQuantity(row.status === 'needed' ? row.neededQuantity : row.quantity, row.unit);
          const taskIds = new Set(row.sources.map((source) => source.taskId));
          const neededBy = showNeededBy ? formatDate(row.neededBy) : null;
          const money = row.status === 'needed' ? row.estimate : row.spent;
          const isOpen = expanded[row.key] ?? false;
          return (
            <li key={row.key} className={`shopping-item shopping-item-${row.status}`}>
              <div className="shopping-item-row">
                <button
                  type="button"
                  className="shopping-item-check"
                  aria-pressed={row.status !== 'needed'}
                  aria-label={
                    row.status === 'needed' ? `Mark ${row.description} bought` : `Put ${row.description} back on the list`
                  }
                  disabled={!checkable || busyKey === row.key}
                  onClick={() => void tick(row)}
                >
                  <span className="shopping-item-box" aria-hidden="true">
                    {row.status === 'purchased' ? '✓' : row.status === 'on_hand' ? '⌂' : row.status === 'skipped' ? '–' : ''}
                  </span>
                  <span className="shopping-item-text">
                    <span className="shopping-item-description">
                      {quantity && <span className="shopping-item-qty">{quantity} </span>}
                      {row.description}
                    </span>
                    <span className="shopping-item-meta">
                      {[
                        rowAssigneeText(row, people, currentUserId),
                        neededBy ? `needed by ${neededBy}` : null,
                        showStore && row.store ? row.store : null,
                        taskIds.size > 1
                          ? `from ${taskIds.size} tasks`
                          : row.sources[0]?.nodeTitle || row.sources[0]?.taskTitle,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </span>
                </button>
                {money > 0 && <span className="shopping-item-price">{formatMoney(money)}</span>}
                <button
                  type="button"
                  className="shopping-item-more"
                  aria-label={`Where ${row.description} is used`}
                  aria-expanded={isOpen}
                  onClick={() => setExpanded((current) => ({ ...current, [row.key]: !isOpen }))}
                >
                  ⋯
                </button>
              </div>
              {isOpen && (
                <ul className="shopping-row-sources">
                  {row.sources.map((source) => {
                    const project = source.projectId ? projectNames?.[source.projectId]?.name : undefined;
                    const label = [
                      project,
                      source.taskTitle,
                      source.path.length > 0 ? source.nodeTitle : null,
                    ]
                      .filter(Boolean)
                      .join(' › ');
                    return (
                      <li key={`${source.taskId}-${source.lineId}`}>
                        {onOpenTask ? (
                          <button
                            type="button"
                            className="task-breadcrumb-link"
                            onClick={() => onOpenTask(source.taskId, source.path, source.projectId)}
                          >
                            {label}
                          </button>
                        ) : (
                          <span>{label}</span>
                        )}
                        <span className="muted">
                          {' '}
                          · {formatQuantity(source.quantity, source.unit) || '1'}
                          {source.status !== 'needed' ? ` · ${source.status.replace('_', ' ')}` : ''}
                          {source.assigneeId
                            ? ` · ${source.assigneeId === currentUserId ? 'you' : people?.[source.assigneeId] ?? 'someone'} getting it`
                            : ''}
                          {formatDate(source.dueDate) ? ` · due ${formatDate(source.dueDate)}` : ''}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
