import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type FormEvent } from 'react';
import {
  addMaterialItem,
  addShoppingStaples,
  deleteMaterialItem,
  dismissShoppingSuggestion,
  finishShoppingTrip,
  getShoppingContext,
  getTaskComments,
  getStoreLocations,
  resolveShoppingStore,
  saveStoreLocation,
  setShoppingStaples,
  setStoreHere,
  updateMaterialItem,
  updateStore,
} from '../api/client';
import type {
  Attachment,
  AssigneeFilter,
  CadenceSuggestion,
  ItemStatus,
  MaterialLine,
  MaterialLineInput,
  Project,
  ShoppingContext,
  ShoppingStaple,
  Store,
  StoreLocation,
  StoreLocationInput,
  Task,
} from '../types';
import {
  anyAssigned,
  formatLocation,
  groupForStore,
  indexLocations,
  isItemSatisfied,
  itemKeyOf,
  itemStatus,
  parseShoppingList,
  sameStoreName,
  shoppingTotals,
} from '../types';
import { formatMoney } from '../utils/costRollup';
import {
  formatQuantity,
  groupShoppingLines,
  listStores,
  memberName,
  projectMembers,
  type ShoppingGroupBy,
} from '../utils/shopping';
import { findSubtaskByPath } from '../utils/taskTree';
import { LinePhotoThumb, PhotoCaptureButton, useTaskPhotos } from './photos';
import { StaplesPanel, SuggestionsPanel, WalkingOrderEditor, WhereWasItForm } from './ShoppingStoreExtras';
import { TaskCommentsSection } from './TaskCommentsSection';

const GROUP_BY_KEY = 'qtask.shopping.groupBy';
const ASK_PRICE_KEY = 'qtask.shopping.askPrice';
const ASK_WHERE_KEY = 'qtask.shopping.askWhere';
const STORE_KEY = 'qtask.shopping.store.';

function readLocal(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocal(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Private mode / storage blocked: preferences just are not remembered.
  }
}
const WHO_KEY = 'qtask.shopping.who';
const LONG_PRESS_MS = 500;

const STATUS_LABELS: Record<ItemStatus, string> = {
  needed: 'Needed',
  purchased: 'In cart',
  on_hand: 'On hand',
  skipped: 'Skipped',
};

function readGroupBy(): ShoppingGroupBy {
  const stored = typeof localStorage !== 'undefined' ? localStorage.getItem(GROUP_BY_KEY) : null;
  return stored === 'store' || stored === 'none' || stored === 'assignee' ? stored : 'category';
}

function readWho(): AssigneeFilter {
  const stored = readLocal(WHO_KEY);
  return stored === 'mine' || stored === 'mine_unclaimed' ? stored : 'all';
}

function parsePrice(raw: string): number | null {
  const n = Number.parseFloat(raw.replace(',', '.'));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

interface EditDraft {
  lineId: string;
  description: string;
  quantity: string;
  unit: string;
  unitPrice: string;
  category: string;
  store: string;
  note: string;
  /** '' = anyone. */
  assigneeId: string;
}

function draftFor(line: MaterialLine): EditDraft {
  return {
    lineId: line._id ?? '',
    description: line.description,
    quantity: String(line.quantity ?? ''),
    unit: line.unit ?? '',
    unitPrice: line.unitPrice ? String(line.unitPrice) : '',
    category: line.category ?? '',
    store: line.store ?? '',
    note: line.note ?? '',
    assigneeId: line.assigneeId ?? '',
  };
}

export interface ShoppingModeProps {
  task: Task;
  /** Subtask path whose lines to shop; empty = the task's own lines. */
  path?: string[];
  project: Project | null;
  currentUserId?: string;
  /** Editor: may add, edit and remove items. */
  canEdit: boolean;
  /** Executor: may check items off and finish the trip. */
  canCheck: boolean;
  onTaskChange: (task: Task) => void;
  onClose?: () => void;
}

/**
 * The in-store view over any task's materials (docs/Shopping_Plan.md §5.2). Every change goes
 * through the per-item endpoints, so two people shopping the same list never overwrite each
 * other; changes show at once and are rolled back if the server refuses them.
 */
export function ShoppingMode({
  task,
  path = [],
  project,
  currentUserId,
  canEdit,
  canCheck,
  onTaskChange,
  onClose,
}: ShoppingModeProps) {
  const node = path.length === 0 ? task : findSubtaskByPath(task.subtasks ?? [], path);
  const photoPath = path.length > 0 ? path : undefined;
  const serverLines = useMemo(
    () => (node?.materials ?? []).filter((line) => line._id && line.description.trim()),
    [node]
  );

  const [groupBy, setGroupBy] = useState<ShoppingGroupBy>(readGroupBy);
  const [storeFilter, setStoreFilter] = useState<string>(() => readLocal(`${STORE_KEY}${task._id}`) ?? '');
  const [askWhere, setAskWhere] = useState(() => readLocal(ASK_WHERE_KEY) !== 'false');
  const [context, setContext] = useState<ShoppingContext | null>(null);
  const [locations, setLocations] = useState<Map<string, StoreLocation>>(new Map());
  const [wherePrompt, setWherePrompt] = useState<string | null>(null);
  const [walkOpen, setWalkOpen] = useState(false);
  const [newStore, setNewStore] = useState<string | null>(null);
  const [extrasBusy, setExtrasBusy] = useState(false);
  const [who, setWho] = useState<AssigneeFilter>(readWho);
  const [askPrice, setAskPrice] = useState(() => localStorage.getItem(ASK_PRICE_KEY) === 'true');
  const [overrides, setOverrides] = useState<Record<string, { seq: number; patch: Partial<MaterialLine> }>>({});
  const [pricePrompt, setPricePrompt] = useState<{ lineId: string; value: string } | null>(null);
  const [menuLineId, setMenuLineId] = useState<string | null>(null);
  const [editing, setEditing] = useState<EditDraft | null>(null);
  const [quickAdd, setQuickAdd] = useState('');
  const [adding, setAdding] = useState(false);
  const [cartOpen, setCartOpen] = useState(false);
  const [finishing, setFinishing] = useState<{ store: string } | null>(null);
  const [finishBusy, setFinishBusy] = useState(false);
  const photos = useTaskPhotos();
  const [receiptPhoto, setReceiptPhoto] = useState<Attachment | null>(null);
  const canReadReceipt = Boolean(receiptPhoto && photos?.readModes(receiptPhoto).includes('receipt'));
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Per-item comments (docs/Shopping_Plan.md §9): counts for the badges, and the open thread.
  const [commentCounts, setCommentCounts] = useState<Record<string, number>>({});
  const [commentsLineId, setCommentsLineId] = useState<string | null>(null);
  const [commentsRefresh, setCommentsRefresh] = useState(0);
  const seqRef = useRef(0);
  const longPressRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressFiredRef = useRef(false);

  useEffect(() => {
    localStorage.setItem(GROUP_BY_KEY, groupBy);
  }, [groupBy]);
  useEffect(() => {
    localStorage.setItem(ASK_PRICE_KEY, String(askPrice));
  }, [askPrice]);
  useEffect(() => {
    writeLocal(WHO_KEY, who);
  }, [who]);
  useEffect(() => {
    writeLocal(ASK_WHERE_KEY, String(askWhere));
  }, [askWhere]);
  useEffect(() => {
    writeLocal(`${STORE_KEY}${task._id}`, storeFilter || null);
  }, [storeFilter, task._id]);

  const pathKey = path.join(',');
  const loadContext = useCallback(async () => {
    try {
      setContext(await getShoppingContext(task._id, pathKey ? pathKey.split(',') : []));
    } catch {
      // Stores and suggestions are extras: the list works without them (e.g. an older server).
      setContext(null);
    }
  }, [task._id, pathKey]);
  useEffect(() => {
    void loadContext();
  }, [loadContext]);

  /** The Store record behind the chosen store name, if there is one. */
  const activeStore: Store | null = useMemo(
    () => (storeFilter ? context?.stores.find((store) => sameStoreName(store.name, storeFilter)) ?? null : null),
    [context, storeFilter]
  );
  const activeStoreId = activeStore?._id ?? null;
  useEffect(() => {
    setLocations(new Map());
    setWalkOpen(false);
    if (!activeStoreId) return;
    let cancelled = false;
    getStoreLocations(activeStoreId)
      .then(({ locations: found }) => {
        if (!cancelled) setLocations(indexLocations(found));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [activeStoreId]);
  useEffect(() => () => {
    if (longPressRef.current) clearTimeout(longPressRef.current);
  }, []);
  useEffect(() => {
    let cancelled = false;
    getTaskComments(task._id, undefined, { lines: 'all' })
      .then(({ comments }) => {
        if (cancelled) return;
        const counts: Record<string, number> = {};
        for (const comment of comments) {
          if (comment.materialLineId) counts[comment.materialLineId] = (counts[comment.materialLineId] ?? 0) + 1;
        }
        setCommentCounts(counts);
      })
      .catch(() => {
        // Badges are optional; the thread still opens from the item menu.
      });
    return () => {
      cancelled = true;
    };
  }, [task._id, commentsRefresh]);

  const lines = useMemo(
    () =>
      serverLines.map((line) => {
        const override = line._id ? overrides[line._id] : undefined;
        return override ? { ...line, ...override.patch } : line;
      }),
    [serverLines, overrides]
  );

  const stores = useMemo(() => {
    const names = listStores(lines);
    for (const store of context?.stores ?? []) {
      if (!names.some((name) => sameStoreName(name, store.name))) names.push(store.name);
    }
    return names.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  }, [lines, context]);
  // Anyone who can see the list can be asked to pick something up; alone, there is no one to ask.
  const members = useMemo(() => projectMembers(project), [project]);
  const canAssign = members.length > 1;
  const claimed = canAssign && anyAssigned(lines);
  // The "who" filter only bites once someone has claimed something, so a stale "mine" never hides a list.
  const effectiveWho: AssigneeFilter = claimed ? who : 'all';
  const effectiveGroupBy: ShoppingGroupBy = groupBy === 'assignee' && !canAssign ? 'category' : groupBy;
  const { groups: plainGroups, inCart } = useMemo(
    () =>
      groupShoppingLines(lines, effectiveGroupBy, storeFilter || null, {
        who: effectiveWho,
        currentUserId,
        nameOf: (userId) => memberName(userId, project, currentUserId),
      }),
    [lines, effectiveGroupBy, storeFilter, effectiveWho, currentUserId, project]
  );
  // At a known store, by category: walk the store's order, unknown spots last in "Find".
  const walking = Boolean(activeStore) && effectiveGroupBy === 'category';
  const groups = useMemo(() => {
    if (!walking || !activeStore) return plainGroups.map((group) => ({ ...group, find: false }));
    const needed = plainGroups.flatMap((group) => group.lines);
    return groupForStore(needed, (line) => line, { categoryOrder: activeStore.categoryOrder, locations }).map((group) => ({
      key: group.key,
      label: group.label,
      lines: group.items,
      find: group.find,
    }));
  }, [walking, activeStore, plainGroups, locations]);
  const neededLines = useMemo(() => lines.filter((line) => !isItemSatisfied(line)), [lines]);
  const neededKeys = useMemo(() => new Set(neededLines.map((line) => itemKeyOf(line.description))), [neededLines]);
  const suggestions = useMemo(
    () => (context?.suggestions ?? []).filter((suggestion) => !neededKeys.has(suggestion.itemKey)),
    [context, neededKeys]
  );
  const canUseStores = Boolean(context?.canUseStores) && canCheck;
  const totals = useMemo(() => shoppingTotals(lines), [lines]);
  const showMoney = lines.some((line) => (line.unitPrice ?? 0) > 0 || (line.actualUnitPrice ?? 0) > 0);
  const tripReady = lines.some((line) => {
    const status = itemStatus(line);
    return status === 'purchased' || status === 'skipped';
  });
  const title = path.length === 0 ? task.title : node?.title ?? task.title;

  const changeLine = async (line: MaterialLine, patch: Partial<MaterialLineInput>, optimistic: Partial<MaterialLine>) => {
    const lineId = line._id;
    if (!lineId) return;
    const seq = ++seqRef.current;
    setError(null);
    setOverrides((current) => ({
      ...current,
      [lineId]: { seq, patch: { ...(current[lineId]?.patch ?? {}), ...optimistic } },
    }));
    try {
      const { task: saved } = await updateMaterialItem(task._id, lineId, patch, path);
      onTaskChange(saved);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update item');
    } finally {
      setOverrides((current) => {
        if (current[lineId]?.seq !== seq) return current;
        const next = { ...current };
        delete next[lineId];
        return next;
      });
    }
  };

  const setStatus = (line: MaterialLine, status: ItemStatus, actualUnitPrice?: number) => {
    setMenuLineId(null);
    setPricePrompt(null);
    const patch: Partial<MaterialLineInput> = { status };
    const optimistic: Partial<MaterialLine> = { status };
    if (actualUnitPrice !== undefined) {
      patch.actualUnitPrice = actualUnitPrice;
      optimistic.actualUnitPrice = actualUnitPrice;
    }
    if (status === 'purchased') {
      optimistic.purchasedBy = currentUserId;
      optimistic.purchasedAt = new Date().toISOString();
      // "Where was it?" — one optional tap, only when this store has no spot for it yet.
      if (askWhere && activeStore && canUseStores && line._id && !locations.has(itemKeyOf(line.description))) {
        setWherePrompt(line._id);
      }
    } else if (wherePrompt === line._id) {
      setWherePrompt(null);
    }
    void changeLine(line, patch, optimistic);
  };

  const saveLocation = async (input: StoreLocationInput) => {
    if (!activeStore) return;
    setError(null);
    try {
      const { location } = await saveStoreLocation(activeStore._id, input);
      setLocations((current) => new Map(current).set(location.itemKey, location));
      setWherePrompt(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save where it was');
    }
  };

  const chooseStore = (value: string) => {
    if (value === '__new__') {
      setNewStore('');
      return;
    }
    setNewStore(null);
    setWherePrompt(null);
    setStoreFilter(value);
  };

  const createStore = async (event: FormEvent) => {
    event.preventDefault();
    const name = newStore?.trim();
    if (!name) return;
    setExtrasBusy(true);
    setError(null);
    try {
      const { store } = await resolveShoppingStore(task._id, name);
      setContext((current) =>
        current && !current.stores.some((other) => other._id === store._id)
          ? { ...current, stores: [...current.stores, store] }
          : current
      );
      setStoreFilter(store.name);
      setNewStore(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add the store');
    } finally {
      setExtrasBusy(false);
    }
  };

  const replaceStore = (store: Store) =>
    setContext((current) =>
      current ? { ...current, stores: current.stores.map((other) => (other._id === store._id ? store : other)) } : current
    );

  const markHere = () => {
    if (!activeStore) return;
    if (!('geolocation' in navigator)) {
      setError('This browser cannot tell where you are');
      return;
    }
    setExtrasBusy(true);
    navigator.geolocation.getCurrentPosition(
      (position) => {
        // The one time a position leaves the device: saved on the store, on request.
        setStoreHere(activeStore._id, {
          lat: position.coords.latitude,
          lng: position.coords.longitude,
          accuracy: position.coords.accuracy,
        })
          .then(({ store }) => {
            replaceStore(store);
            setNotice(`Saved where ${store.name} is.`);
          })
          .catch((err) => setError(err instanceof Error ? err.message : 'Could not save the position'))
          .finally(() => setExtrasBusy(false));
      },
      () => {
        setError('Location permission was not given');
        setExtrasBusy(false);
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 }
    );
  };

  const saveWalkingOrder = async (order: string[] | null) => {
    if (!activeStore) return;
    setError(null);
    try {
      const { store } = await updateStore(activeStore._id, { categoryOrder: order });
      replaceStore(store);
      setWalkOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the walking order');
    }
  };

  const addSuggestion = async (suggestion: CadenceSuggestion) => {
    setError(null);
    try {
      const { task: saved } = await addMaterialItem(
        task._id,
        {
          description: suggestion.description,
          quantity: suggestion.quantity,
          ...(suggestion.unit ? { unit: suggestion.unit } : {}),
        },
        path
      );
      onTaskChange(saved);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add item');
    }
  };

  const dismissSuggestion = async (suggestion: CadenceSuggestion) => {
    setContext((current) =>
      current ? { ...current, suggestions: current.suggestions.filter((other) => other.itemKey !== suggestion.itemKey) } : current
    );
    try {
      await dismissShoppingSuggestion(task._id, suggestion.description);
    } catch {
      // Shown again next time; nothing to tell the shopper.
    }
  };

  const addStaples = async (ids?: string[]) => {
    setExtrasBusy(true);
    setError(null);
    try {
      const { task: saved, added } = await addShoppingStaples(task._id, ids, path);
      onTaskChange(saved);
      setNotice(`Added ${added.length} usual item${added.length === 1 ? '' : 's'}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add the usual items');
    } finally {
      setExtrasBusy(false);
    }
  };

  const saveStaples = async (next: Array<Omit<ShoppingStaple, '_id'> & { _id?: string }>) => {
    setExtrasBusy(true);
    setError(null);
    try {
      const { staples } = await setShoppingStaples(task._id, next);
      setContext((current) => (current ? { ...current, staples } : current));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the usual items');
    } finally {
      setExtrasBusy(false);
    }
  };

  const setAssignee = (line: MaterialLine, assigneeId: string | null) => {
    setMenuLineId(null);
    void changeLine(line, { assigneeId }, { assigneeId: assigneeId ?? undefined });
  };

  const handleCheck = (line: MaterialLine) => {
    if (longPressFiredRef.current) {
      longPressFiredRef.current = false;
      return;
    }
    if (!canCheck) return;
    if (itemStatus(line) !== 'needed') {
      setStatus(line, 'needed');
      return;
    }
    if (askPrice) {
      setPricePrompt({
        lineId: line._id ?? '',
        value: line.actualUnitPrice !== undefined ? String(line.actualUnitPrice) : line.unitPrice ? String(line.unitPrice) : '',
      });
      return;
    }
    setStatus(line, 'purchased');
  };

  const startLongPress = (lineId: string) => {
    longPressFiredRef.current = false;
    if (longPressRef.current) clearTimeout(longPressRef.current);
    longPressRef.current = setTimeout(() => {
      longPressFiredRef.current = true;
      setMenuLineId(lineId);
    }, LONG_PRESS_MS);
  };

  const cancelLongPress = () => {
    if (longPressRef.current) {
      clearTimeout(longPressRef.current);
      longPressRef.current = null;
    }
  };

  const addItems = async (text: string) => {
    const items = parseShoppingList(text);
    if (items.length === 0 || !canEdit) return;
    setAdding(true);
    setError(null);
    try {
      // One POST per item (never a whole-list save), in order.
      for (const item of items) {
        const { task: saved } = await addMaterialItem(
          task._id,
          {
            description: item.description,
            quantity: item.quantity,
            ...(item.unit ? { unit: item.unit } : {}),
            ...(storeFilter ? { store: storeFilter } : {}),
          },
          path
        );
        onTaskChange(saved);
      }
      setQuickAdd('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add item');
    } finally {
      setAdding(false);
    }
  };

  const handleQuickAddSubmit = (event: FormEvent) => {
    event.preventDefault();
    void addItems(quickAdd);
  };

  const handleQuickAddPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData.getData('text');
    if (!/\r?\n/.test(pasted.trim())) return;
    event.preventDefault();
    void addItems(pasted);
  };

  const saveEdit = async (event: FormEvent) => {
    event.preventDefault();
    if (!editing) return;
    const line = lines.find((candidate) => candidate._id === editing.lineId);
    if (!line) return;
    const description = editing.description.trim();
    if (!description) {
      setError('Description is required');
      return;
    }
    const quantity = parsePrice(editing.quantity) ?? line.quantity;
    const unitPrice = parsePrice(editing.unitPrice) ?? 0;
    const textOrNull = (value: string) => (value.trim() ? value.trim() : null);
    const patch: Partial<MaterialLineInput> = {
      description,
      quantity,
      unitPrice,
      unit: textOrNull(editing.unit),
      category: textOrNull(editing.category),
      store: textOrNull(editing.store),
      note: textOrNull(editing.note),
    };
    // Only when it changed: re-sending an assignee who has since left the list would be refused.
    if (editing.assigneeId !== (line.assigneeId ?? '')) patch.assigneeId = editing.assigneeId || null;
    setEditing(null);
    await changeLine(line, patch, {
      description,
      quantity,
      unitPrice,
      unit: patch.unit ?? undefined,
      category: patch.category ?? undefined,
      store: patch.store ?? undefined,
      note: patch.note ?? undefined,
      ...(patch.assigneeId !== undefined ? { assigneeId: patch.assigneeId ?? undefined } : {}),
    });
  };

  const removeLine = async (line: MaterialLine) => {
    setMenuLineId(null);
    if (!line._id) return;
    setError(null);
    try {
      const { task: saved } = await deleteMaterialItem(task._id, line._id, path);
      onTaskChange(saved);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove item');
    }
  };

  const openFinish = () => {
    const boughtStores = listStores(lines.filter((line) => itemStatus(line) === 'purchased'));
    setFinishing({ store: storeFilter || (boughtStores.length === 1 ? boughtStores[0]! : '') });
    setNotice(null);
  };

  const finishTrip = async (event: FormEvent) => {
    event.preventDefault();
    if (!finishing) return;
    setFinishBusy(true);
    setError(null);
    try {
      const { task: saved, trip, store: learned } = await finishShoppingTrip(
        task._id,
        { store: finishing.store.trim() || null },
        path
      );
      onTaskChange(saved);
      setFinishing(null);
      setCartOpen(false);
      setWherePrompt(null);
      if (learned) {
        // A first trip at a store creates it; every trip teaches it the walking order.
        setContext((current) =>
          current
            ? {
                ...current,
                stores: current.stores.some((other) => other._id === learned._id)
                  ? current.stores.map((other) => (other._id === learned._id ? learned : other))
                  : [...current.stores, learned],
              }
            : current
        );
      }
      void loadContext();
      // The finished items' comments moved to the trip history.
      setCommentsLineId(null);
      setCommentsRefresh((n) => n + 1);
      const count = trip.items.length;
      setNotice(
        `Trip saved: ${count} item${count === 1 ? '' : 's'}${trip.total > 0 ? `, ${formatMoney(trip.total)}` : ''}${trip.store ? ` at ${trip.store}` : ''}.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not finish the trip');
    } finally {
      setFinishBusy(false);
    }
  };

  const renderMeta = (line: MaterialLine) => {
    const parts: string[] = [];
    const status = itemStatus(line);
    if (status === 'needed' && line.assigneeId && effectiveGroupBy !== 'assignee') {
      const assignee = memberName(line.assigneeId, project, currentUserId) ?? 'someone';
      parts.push(assignee === 'you' ? "you're getting it" : `${assignee} is getting it`);
    }
    if (line.note) parts.push(line.note);
    if (effectiveGroupBy !== 'store' && line.store && !storeFilter) parts.push(line.store);
    if (effectiveGroupBy !== 'category' && line.category) parts.push(line.category);
    if (status === 'purchased') {
      const buyer = memberName(line.purchasedBy, project, currentUserId);
      if (buyer) parts.push(`bought by ${buyer}`);
    } else if (status !== 'needed') {
      parts.push(STATUS_LABELS[status].toLowerCase());
    }
    const adder = memberName(line.addedBy, project, currentUserId);
    if (adder && adder !== 'you') parts.push(`added by ${adder}`);
    const spot = activeStore ? formatLocation(locations.get(itemKeyOf(line.description))) : '';
    if (!spot && parts.length === 0) return null;
    return (
      <>
        {spot && <span className="shopping-item-location">📍 {spot}</span>}
        {parts.length > 0 && <span className="shopping-item-meta">{parts.join(' · ')}</span>}
      </>
    );
  };

  const renderPrice = (line: MaterialLine) => {
    if (!showMoney) return null;
    const quantity = Number(line.quantity) || 0;
    const status = itemStatus(line);
    if (status === 'on_hand' || status === 'skipped') return <span className="shopping-item-price" />;
    const price = status === 'purchased' ? line.actualUnitPrice ?? line.unitPrice : line.unitPrice;
    if (!price) return <span className="shopping-item-price" />;
    return <span className="shopping-item-price">{formatMoney(quantity * price)}</span>;
  };

  const wherePromptLine = wherePrompt ? lines.find((line) => line._id === wherePrompt) : undefined;

  const renderLine = (line: MaterialLine) => {
    const lineId = line._id ?? '';
    const status = itemStatus(line);
    const checked = status !== 'needed';
    const quantity = formatQuantity(line.quantity, line.unit);
    const commentCount = commentCounts[lineId] ?? 0;
    const toggleComments = () => {
      setMenuLineId(null);
      setCommentsLineId((current) => (current === lineId ? null : lineId));
    };
    return (
      <li key={lineId} className={`shopping-item shopping-item-${status}`}>
        <div className="shopping-item-row">
          <button
            type="button"
            className="shopping-item-check"
            aria-pressed={checked}
            aria-label={checked ? `Put ${line.description} back on the list` : `Mark ${line.description} bought`}
            disabled={!canCheck}
            onClick={() => handleCheck(line)}
            onPointerDown={() => startLongPress(lineId)}
            onPointerUp={cancelLongPress}
            onPointerLeave={cancelLongPress}
            onContextMenu={(event) => {
              event.preventDefault();
              cancelLongPress();
              setMenuLineId(lineId);
            }}
          >
            <span className="shopping-item-box" aria-hidden="true">
              {status === 'purchased' ? '✓' : status === 'on_hand' ? '⌂' : status === 'skipped' ? '–' : ''}
            </span>
            <span className="shopping-item-text">
              <span className="shopping-item-description">
                {quantity && <span className="shopping-item-qty">{quantity} </span>}
                {line.description}
              </span>
              {renderMeta(line)}
            </span>
          </button>
          <LinePhotoThumb lineId={lineId} />
          {commentCount > 0 && (
            <button
              type="button"
              className="shopping-item-comments-badge"
              aria-label={`${commentCount} comment${commentCount === 1 ? '' : 's'} on ${line.description}`}
              aria-expanded={commentsLineId === lineId}
              onClick={toggleComments}
            >
              💬 {commentCount}
            </button>
          )}
          {renderPrice(line)}
          {(canCheck || canEdit) && (
            <button
              type="button"
              className="shopping-item-more"
              aria-label={`More actions for ${line.description}`}
              aria-expanded={menuLineId === lineId}
              onClick={() => setMenuLineId((current) => (current === lineId ? null : lineId))}
            >
              ⋯
            </button>
          )}
        </div>

        {pricePrompt?.lineId === lineId && (
          <form
            className="shopping-item-inline"
            onSubmit={(event) => {
              event.preventDefault();
              const price = parsePrice(pricePrompt.value);
              setStatus(line, 'purchased', price ?? undefined);
            }}
          >
            <label>
              <span>Price each</span>
              <input
                type="text"
                inputMode="decimal"
                autoFocus
                value={pricePrompt.value}
                onChange={(event) => setPricePrompt({ lineId, value: event.target.value })}
              />
            </label>
            <button type="submit" className="primary-button">In cart</button>
            <button type="button" className="secondary-button" onClick={() => setStatus(line, 'purchased')}>
              No price
            </button>
            <button type="button" className="secondary-button" onClick={() => setPricePrompt(null)}>
              Cancel
            </button>
          </form>
        )}

        {menuLineId === lineId && (
          <div className="shopping-item-menu" role="menu">
            {canCheck && status !== 'needed' && (
              <button type="button" role="menuitem" onClick={() => setStatus(line, 'needed')}>
                Back on the list
              </button>
            )}
            {canCheck && status !== 'purchased' && (
              <button type="button" role="menuitem" onClick={() => setStatus(line, 'purchased')}>
                In cart
              </button>
            )}
            {canCheck && status === 'purchased' && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuLineId(null);
                  setPricePrompt({ lineId, value: line.actualUnitPrice !== undefined ? String(line.actualUnitPrice) : '' });
                }}
              >
                Enter price
              </button>
            )}
            {canCheck && status === 'purchased' && (
              <PhotoCaptureButton
                taskId={task._id}
                role="purchased"
                subtaskPath={photoPath}
                materialLineId={lineId}
                label="Photo of it"
                onUploaded={() => setMenuLineId(null)}
                onError={setError}
              />
            )}
            {canUseStores && activeStore && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuLineId(null);
                  setWherePrompt(lineId);
                }}
              >
                {locations.has(itemKeyOf(line.description)) ? 'Change where it is' : `Where is it at ${activeStore.name}?`}
              </button>
            )}
            {canCheck && status !== 'on_hand' && (
              <button type="button" role="menuitem" onClick={() => setStatus(line, 'on_hand')}>
                Have it already
              </button>
            )}
            {canCheck && status !== 'skipped' && (
              <button type="button" role="menuitem" onClick={() => setStatus(line, 'skipped')}>
                Skip this trip
              </button>
            )}
            {canAssign && canCheck && status === 'needed' && currentUserId && line.assigneeId !== currentUserId &&
              (canEdit || !line.assigneeId) && (
                <button type="button" role="menuitem" onClick={() => setAssignee(line, currentUserId)}>
                  I'll get it
                </button>
              )}
            {canCheck && currentUserId && line.assigneeId === currentUserId && (
              <button type="button" role="menuitem" onClick={() => setAssignee(line, null)}>
                Not getting it
              </button>
            )}
            <button type="button" role="menuitem" onClick={toggleComments}>
              {commentCount > 0 ? `Comments (${commentCount})` : 'Comment'}
            </button>
            {canEdit && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuLineId(null);
                  setEditing(draftFor(line));
                }}
              >
                Edit
              </button>
            )}
            {canEdit && (
              <button type="button" role="menuitem" className="shopping-item-menu-danger" onClick={() => void removeLine(line)}>
                Remove
              </button>
            )}
          </div>
        )}

        {commentsLineId === lineId && (
          <div className="shopping-item-comments">
            <TaskCommentsSection
              taskId={task._id}
              subtaskPath={path}
              materialLineId={lineId}
              defaultOpen
              title={`Comments on ${line.description}`}
              currentUserId={currentUserId ?? ''}
              canComment={canCheck}
              canModerate={canEdit}
              onCountChange={(count) => setCommentCounts((current) => ({ ...current, [lineId]: count }))}
            />
          </div>
        )}

        {editing?.lineId === lineId && (
          <form className="shopping-item-edit" onSubmit={(event) => void saveEdit(event)}>
            <label className="shopping-edit-wide">
              <span>Item</span>
              <input
                value={editing.description}
                autoFocus
                onChange={(event) => setEditing({ ...editing, description: event.target.value })}
              />
            </label>
            <label>
              <span>Qty</span>
              <input inputMode="decimal" value={editing.quantity} onChange={(event) => setEditing({ ...editing, quantity: event.target.value })} />
            </label>
            <label>
              <span>Unit</span>
              <input value={editing.unit} onChange={(event) => setEditing({ ...editing, unit: event.target.value })} />
            </label>
            <label>
              <span>Est. price each</span>
              <input inputMode="decimal" value={editing.unitPrice} onChange={(event) => setEditing({ ...editing, unitPrice: event.target.value })} />
            </label>
            <label>
              <span>Category</span>
              <input value={editing.category} onChange={(event) => setEditing({ ...editing, category: event.target.value })} />
            </label>
            <label>
              <span>Store</span>
              <input value={editing.store} list="shopping-store-options" onChange={(event) => setEditing({ ...editing, store: event.target.value })} />
            </label>
            {canAssign && (
              <label>
                <span>Who is getting it</span>
                <select
                  value={editing.assigneeId}
                  onChange={(event) => setEditing({ ...editing, assigneeId: event.target.value })}
                >
                  <option value="">Anyone</option>
                  {members.map((member) => (
                    <option key={member.userId} value={member.userId}>
                      {member.userId === currentUserId ? `Me (${member.name})` : member.name}
                    </option>
                  ))}
                  {editing.assigneeId && !members.some((member) => member.userId === editing.assigneeId) && (
                    <option value={editing.assigneeId}>Someone no longer on the list</option>
                  )}
                </select>
              </label>
            )}
            <label className="shopping-edit-wide">
              <span>Note</span>
              <input value={editing.note} onChange={(event) => setEditing({ ...editing, note: event.target.value })} />
            </label>
            <div className="shopping-edit-actions">
              <button type="submit" className="primary-button">Save</button>
              <button type="button" className="secondary-button" onClick={() => setEditing(null)}>
                Cancel
              </button>
            </div>
          </form>
        )}
      </li>
    );
  };

  if (!node) {
    return <p className="muted">This list no longer exists.</p>;
  }

  return (
    <section className="shopping-mode" aria-label={`Shopping: ${title}`}>
      <header className="shopping-mode-header">
        <h3 className="panel-title">🛒 {title}</h3>
        {onClose && (
          <button type="button" className="secondary-button" onClick={onClose}>
            Details
          </button>
        )}
      </header>

      <div className="shopping-mode-controls">
        <label>
          <span>Group</span>
          <select value={effectiveGroupBy} onChange={(event) => setGroupBy(event.target.value as ShoppingGroupBy)}>
            <option value="category">By category</option>
            <option value="store">By store</option>
            {canAssign && <option value="assignee">By who is getting it</option>}
            <option value="none">List order</option>
          </select>
        </label>
        {claimed && (
          <label>
            <span>Who</span>
            <select value={who} onChange={(event) => setWho(event.target.value as AssigneeFilter)}>
              <option value="all">Everyone's</option>
              <option value="mine">Just mine</option>
              <option value="mine_unclaimed">Mine + unclaimed</option>
            </select>
          </label>
        )}
        {(stores.length > 0 || canUseStores) && (
          <label>
            <span>Store</span>
            <select
              value={newStore !== null ? '__new__' : stores.find((store) => sameStoreName(store, storeFilter)) ?? storeFilter}
              onChange={(event) => chooseStore(event.target.value)}
            >
              <option value="">All stores</option>
              {stores.map((store) => (
                <option key={store} value={store}>
                  At {store}
                </option>
              ))}
              {canUseStores && <option value="__new__">+ New store…</option>}
            </select>
          </label>
        )}
        {canCheck && activeStore && canUseStores && (
          <label className="shopping-mode-toggle">
            <input type="checkbox" checked={askWhere} onChange={(event) => setAskWhere(event.target.checked)} />
            <span>Ask where it was</span>
          </label>
        )}
        {canCheck && (
          <label className="shopping-mode-toggle">
            <input type="checkbox" checked={askPrice} onChange={(event) => setAskPrice(event.target.checked)} />
            <span>Ask price on check-off</span>
          </label>
        )}
      </div>
      {newStore !== null && (
        <form className="shopping-new-store" onSubmit={(event) => void createStore(event)}>
          <input
            value={newStore}
            autoFocus
            placeholder="Store name, e.g. Home Depot — Main St"
            aria-label="New store name"
            onChange={(event) => setNewStore(event.target.value)}
          />
          <button type="submit" className="primary-button" disabled={extrasBusy || !newStore.trim()}>
            Add store
          </button>
          <button type="button" className="secondary-button" onClick={() => setNewStore(null)}>
            Cancel
          </button>
        </form>
      )}

      {activeStore && (
        <div className="shopping-store-bar">
          <span className="shopping-store-name">
            {walking ? 'Walking order' : 'Shopping'} at <strong>{activeStore.name}</strong>
            {activeStore.geo && <span className="muted"> · 📍 location saved</span>}
          </span>
          {canUseStores && (
            <button type="button" className="secondary-button" disabled={extrasBusy} onClick={markHere}>
              I’m here now
            </button>
          )}
          {context?.canManageStores && effectiveGroupBy === 'category' && (
            <button
              type="button"
              className="secondary-button"
              aria-expanded={walkOpen}
              onClick={() => setWalkOpen((open) => !open)}
            >
              Walking order
            </button>
          )}
        </div>
      )}
      {walkOpen && activeStore && (
        <WalkingOrderEditor
          key={activeStore._id + activeStore.updatedAt}
          store={activeStore}
          listCategories={lines.map((line) => line.category)}
          onSave={saveWalkingOrder}
          onClose={() => setWalkOpen(false)}
        />
      )}

      <datalist id="shopping-store-options">
        {stores.map((store) => (
          <option key={store} value={store} />
        ))}
      </datalist>

      {canEdit && (
        <form className="shopping-quick-add" onSubmit={handleQuickAddSubmit}>
          <input
            type="text"
            value={quickAdd}
            placeholder="Add items — “2 kg apples, milk x2” or paste a list"
            aria-label="Add items"
            disabled={adding}
            onChange={(event) => setQuickAdd(event.target.value)}
            onPaste={handleQuickAddPaste}
          />
          <button type="submit" className="primary-button" disabled={adding || !quickAdd.trim()}>
            {adding ? 'Adding…' : 'Add'}
          </button>
        </form>
      )}

      {error && <p className="error-banner" role="alert">{error}</p>}
      {canEdit && <SuggestionsPanel suggestions={suggestions} onAdd={(s) => void addSuggestion(s)} onDismiss={(s) => void dismissSuggestion(s)} />}
      {context && (context.staples.length > 0 || context.canEditStaples) && (
        <StaplesPanel
          staples={context.staples}
          neededLines={neededLines}
          onList={neededKeys}
          canEdit={context.canEditStaples && canEdit}
          busy={extrasBusy}
          onAdd={(ids) => void addStaples(ids)}
          onSave={(next) => void saveStaples(next)}
        />
      )}
      {notice && <p className="shopping-mode-notice" role="status">{notice}</p>}

      {/* Above the list, not in the row: a checked-off row moves into the collapsed "In cart" group. */}
      {wherePromptLine && activeStore && (
        <WhereWasItForm
          line={wherePromptLine}
          store={activeStore}
          existing={locations.get(itemKeyOf(wherePromptLine.description))}
          taskId={task._id}
          subtaskPath={photoPath}
          onSave={saveLocation}
          onSkip={() => setWherePrompt(null)}
          onError={setError}
        />
      )}

      <div className="shopping-mode-totals" aria-live="polite">
        <span>
          {totals.satisfied}/{totals.total} done
        </span>
        {showMoney && (
          <>
            <span>
              Cart {formatMoney(totals.spent)}
              {Math.abs(totals.spent - totals.spentEstimate) >= 0.005 && (
                <span className="muted"> (est {formatMoney(totals.spentEstimate)})</span>
              )}
            </span>
            <span>Still to buy ~{formatMoney(totals.remaining)}</span>
          </>
        )}
      </div>

      {lines.length === 0 ? (
        <p className="muted shopping-mode-empty">
          {canEdit ? 'Nothing on the list yet. Add something above.' : 'Nothing on the list.'}
        </p>
      ) : (
        <>
          {groups.length === 0 && <p className="muted shopping-mode-empty">Everything is in the cart.</p>}
          {groups.map((group) => (
            <div key={group.key} className={`shopping-group${group.find ? ' shopping-group-find' : ''}`}>
              {group.label && (
                <h4 className="shopping-group-title">
                  {group.label}
                  {group.find && <span className="shopping-group-hint"> · no spot remembered at {activeStore?.name}</span>}
                </h4>
              )}
              <ul className="shopping-items">{group.lines.map(renderLine)}</ul>
            </div>
          ))}

          {inCart.length > 0 && (
            <div className="shopping-group shopping-cart">
              <button
                type="button"
                className="shopping-cart-toggle"
                aria-expanded={cartOpen}
                onClick={() => setCartOpen((open) => !open)}
              >
                <span className={`project-toolbar-chevron${cartOpen ? ' expanded' : ''}`} aria-hidden="true">
                  ›
                </span>
                In cart ({inCart.length})
              </button>
              {cartOpen && <ul className="shopping-items">{inCart.map(renderLine)}</ul>}
            </div>
          )}
        </>
      )}

      {canCheck && (
        <div className="shopping-finish">
          {finishing ? (
            <form className="shopping-finish-form" onSubmit={(event) => void finishTrip(event)}>
              <p className="muted">
                Bought and skipped items move to the trip history; items still needed stay on the list.
              </p>
              <label>
                <span>Store</span>
                <input
                  value={finishing.store}
                  list="shopping-store-options"
                  placeholder="Optional"
                  onChange={(event) => setFinishing({ store: event.target.value })}
                />
              </label>
              <PhotoCaptureButton
                taskId={task._id}
                role="receipt"
                subtaskPath={photoPath}
                label="Receipt photo"
                disabled={finishBusy}
                onUploaded={(photo) => {
                  setReceiptPhoto(photo);
                  setNotice('Receipt saved to the task photos');
                }}
                onError={setError}
              />
              {canReadReceipt && (
                <button
                  type="button"
                  className="secondary-button"
                  disabled={finishBusy}
                  title="Fill in what each bought item really cost; you review it first"
                  onClick={() => photos?.readPhoto(receiptPhoto!, 'receipt')}
                >
                  Read prices from receipt
                </button>
              )}
              <button type="submit" className="primary-button" disabled={finishBusy}>
                {finishBusy ? 'Saving…' : 'Save trip'}
              </button>
              <button type="button" className="secondary-button" disabled={finishBusy} onClick={() => setFinishing(null)}>
                Cancel
              </button>
            </form>
          ) : (
            <button type="button" className="primary-button" disabled={!tripReady} onClick={openFinish}>
              Finish trip
            </button>
          )}
        </div>
      )}
    </section>
  );
}
