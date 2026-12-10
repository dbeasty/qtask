import { useCallback, useEffect, useMemo, useState } from 'react';
import { getShoppingList } from '../api/client';
import { ShoppingRowList } from '../components/ShoppingRowList';
import type { GlobalShoppingList } from '../types';
import { formatMoney } from '../utils/costRollup';
import { groupRowsByStoreAndCategory } from '../utils/shopping';

const STORE_KEY = 'qtask.shopping.globalStore';

interface ShoppingPageProps {
  refreshKey?: number;
  onOpenTask?: (taskId: string, path: string[], projectId: string | null) => void;
  onChanged?: () => void;
}

/**
 * "I'm at Costco — what do I need from anywhere?" (docs/Shopping_Plan.md §5.4): every needed
 * line across all tasks and projects the user can reach, by store, then category.
 */
export function ShoppingPage({ refreshKey = 0, onOpenTask, onChanged }: ShoppingPageProps) {
  const [store, setStore] = useState<string>(() => localStorage.getItem(STORE_KEY) ?? '');
  const [list, setList] = useState<GlobalShoppingList | null>(null);
  const [stores, setStores] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await getShoppingList({ store: store || null });
      setList(next);
      setStores(next.stores);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load shopping');
    }
  }, [store]);

  useEffect(() => {
    localStorage.setItem(STORE_KEY, store);
    void load();
  }, [load, refreshKey, store]);

  const groups = useMemo(() => groupRowsByStoreAndCategory(list?.rows ?? []), [list]);
  const storeOptions = store && !stores.some((s) => s.toLowerCase() === store.toLowerCase()) ? [store, ...stores] : stores;

  return (
    <section className="shopping-page">
      <div className="shopping-page-header">
        <h2>🛒 Shopping</h2>
        <div className="shopping-mode-controls">
          <label>
            <span>I'm at</span>
            <select value={store} onChange={(event) => setStore(event.target.value)}>
              <option value="">Any store</option>
              {storeOptions.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>
      <p className="muted">
        Everything still needed across your lists and projects{store ? `, for ${store} (and items with no store)` : ''}.
      </p>

      {error && <p className="error-banner">{error}</p>}
      {!list && !error && <p className="muted">Loading…</p>}
      {list && (
        <div className="shopping-page-body">
          <div className="shopping-mode-totals">
            <span>
              {list.totals.needed} item{list.totals.needed === 1 ? '' : 's'} to buy
            </span>
            {list.totals.estimate > 0 && <span>~{formatMoney(list.totals.estimate)}</span>}
          </div>
          {groups.length === 0 && <p className="muted">Nothing to buy. 🎉</p>}
          {groups.map((group) => (
            <div key={group.store ?? '__none__'} className="shopping-store-group">
              <h3>{group.label}</h3>
              {group.categories.map((category) => (
                <div key={category.category ?? '__none__'} className="shopping-group">
                  <h4 className="shopping-group-title">{category.label}</h4>
                  <ShoppingRowList
                    rows={category.rows}
                    showNeededBy
                    projectNames={list.projects}
                    people={list.people}
                    onOpenTask={onOpenTask}
                    onChanged={() => {
                      void load();
                      onChanged?.();
                    }}
                  />
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
