import { useCallback, useEffect, useState } from 'react';
import { getProjectShopping } from '../api/client';
import type { ProjectShoppingList } from '../types';
import { formatMoney } from '../utils/costRollup';
import { ShoppingRowList } from './ShoppingRowList';

interface ProjectShoppingPanelProps {
  projectId: string;
  refreshKey?: number;
  onOpenTask?: (taskId: string, path: string[], projectId: string) => void;
  onChanged?: () => void;
}

/**
 * Project → Shopping tab (docs/Shopping_Plan.md §5.3): every material line in the project and
 * its sub-projects, duplicates merged, what blocks the earliest job first.
 */
export function ProjectShoppingPanel({ projectId, refreshKey = 0, onOpenTask, onChanged }: ProjectShoppingPanelProps) {
  const [list, setList] = useState<ProjectShoppingList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showDone, setShowDone] = useState(false);

  const load = useCallback(async () => {
    try {
      setList(await getProjectShopping(projectId));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load the shopping list');
    }
  }, [projectId]);

  useEffect(() => {
    setList(null);
    void load();
  }, [load, refreshKey]);

  if (error) return <p className="error-banner">{error}</p>;
  if (!list) return <p className="muted">Loading…</p>;

  const needed = list.rows.filter((row) => row.status === 'needed');
  const done = list.rows.filter((row) => row.status !== 'needed');

  return (
    <div className="project-shopping">
      <div className="shopping-mode-totals">
        <span>
          {needed.length} to buy{done.length > 0 ? ` · ${done.length} done` : ''}
        </span>
        {(list.totals.estimate > 0 || list.totals.spent > 0) && (
          <>
            <span>To buy ~{formatMoney(list.totals.estimate)}</span>
            <span>Spent {formatMoney(list.totals.spent)}</span>
          </>
        )}
      </div>

      {list.rows.length === 0 ? (
        <p className="muted">
          No materials in this project yet. Add them to the tasks that use them; they are listed here together.
        </p>
      ) : (
        <>
          {needed.length > 0 ? (
            <ShoppingRowList
              rows={needed}
              people={list.people}
              showNeededBy
              showStore
              onOpenTask={
                onOpenTask ? (taskId, path, sourceProjectId) => onOpenTask(taskId, path, sourceProjectId ?? projectId) : undefined
              }
              onChanged={() => {
                void load();
                onChanged?.();
              }}
            />
          ) : (
            <p className="muted">Everything is bought or on hand.</p>
          )}
          {done.length > 0 && (
            <div className="shopping-group shopping-cart">
              <button
                type="button"
                className="shopping-cart-toggle"
                aria-expanded={showDone}
                onClick={() => setShowDone((open) => !open)}
              >
                <span className={`project-toolbar-chevron${showDone ? ' expanded' : ''}`} aria-hidden="true">
                  ›
                </span>
                Bought or on hand ({done.length})
              </button>
              {showDone && (
                <ShoppingRowList
                  rows={done}
                  people={list.people}
                  onOpenTask={
                    onOpenTask ? (taskId, path, sourceProjectId) => onOpenTask(taskId, path, sourceProjectId ?? projectId) : undefined
                  }
                  onChanged={() => {
                    void load();
                    onChanged?.();
                  }}
                />
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
