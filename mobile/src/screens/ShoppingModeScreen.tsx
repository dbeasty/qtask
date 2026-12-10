import {
  anyAssigned,
  itemKeyOf,
  parseShoppingList,
  projectMembers,
  sameStoreName,
  shoppingTotals,
  type CadenceSuggestion,
  type Comment,
  type ItemStatus,
  type Project,
  type StoreLocationInput,
  type Task,
} from '@qtask/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  SectionList,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  addShoppingStaples,
  ApiError,
  createItemComment,
  deleteComment,
  dismissShoppingSuggestion,
  finishShoppingTrip,
  getTask,
  listItemComments,
  listProjects,
  setShoppingStaples,
} from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { ShoppingExtras } from '../components/shopping/ShoppingExtras';
import { WhereWasItModal } from '../components/shopping/WhereWasItModal';
import { ItemCommentsModal } from '../components/shopping/ItemCommentsModal';
import { ShoppingEditModal, type ShoppingEditValues } from '../components/shopping/ShoppingEditModal';
import { ShoppingItemActions } from '../components/shopping/ShoppingItemActions';
import { ShoppingItemRow } from '../components/shopping/ShoppingItemRow';
import { PriceModal } from '../components/shopping/PriceModal';
import { askAndCapture, getPhotoOutbox, PhotoCaptureButton, ReadReceiptButton } from '../photos';
import { usePhotoAccess } from '../photos/usePhotoAccess';
import { flushShoppingOutbox, shoppingOutbox, useOutboxSnapshot, useShoppingActions } from '../shopping/shoppingSync';
import {
  applyPendingOps,
  editPatch,
  filterByAssignee,
  flattenTaskLines,
  formatMoney,
  storesOf,
  type GroupBy,
  type ShoppingLine,
} from '../shopping/shoppingView';
import {
  linesForStore,
  locationText,
  sectionsForStore,
  shouldAskWhere,
  staplesToAdd,
  storeChoices,
} from '../shopping/storeView';
import { useShoppingStores } from '../shopping/useShoppingStores';

type Section = {
  key: string;
  title: string;
  data: ShoppingLine[];
  collapsible?: boolean;
  collapsed?: boolean;
  /** The "Find" group: no remembered spot at this store. */
  find?: boolean;
};

export function ShoppingModeScreen({ route, navigation }: any) {
  const { taskId } = route.params as { taskId: string };
  const queryClient = useQueryClient();
  const { data: task, isLoading, error, refetch, isRefetching } = useQuery({
    queryKey: ['task', taskId],
    queryFn: () => getTask(taskId),
  });
  const outbox = useOutboxSnapshot();
  const actions = useShoppingActions(taskId);
  const photoAccess = usePhotoAccess(task);
  const { user } = useAuth();
  const currentUserId = user?.id;
  // Same cache as usePhotoAccess: the task's project gives who can be asked to pick something up.
  const { data: projects } = useQuery({ queryKey: ['projects'], queryFn: listProjects });
  const projectId = task?.projectId ?? task?.projectIds?.[0];
  const project: Project | undefined = projects?.find((p) => p._id === projectId);
  const members = useMemo(() => projectMembers(project), [project]);
  const canAssign = members.length > 1;
  const nameOf = (userId: string | undefined): string | null => {
    if (!userId) return null;
    if (userId === currentUserId) return 'you';
    return members.find((m) => m.userId === userId)?.name ?? 'someone';
  };

  const [quickAdd, setQuickAdd] = useState('');
  const [groupBy, setGroupBy] = useState<GroupBy>('category');
  const [storeFilter, setStoreFilter] = useState<string | null>(null);
  const [justMine, setJustMine] = useState(false);
  const [askPrice, setAskPrice] = useState(false);
  const [showCart, setShowCart] = useState(false);
  const [showSetAside, setShowSetAside] = useState(false);
  const [menuFor, setMenuFor] = useState<ShoppingLine | null>(null);
  const [priceFor, setPriceFor] = useState<{ item: ShoppingLine; checkOff: boolean } | null>(null);
  const [editing, setEditing] = useState<ShoppingLine | null>(null);
  const [finishSupported, setFinishSupported] = useState(true);
  const [whereFor, setWhereFor] = useState<ShoppingLine | null>(null);
  const [extrasBusy, setExtrasBusy] = useState(false);
  const shopping = useShoppingStores(taskId, storeFilter);
  const [commentsFor, setCommentsFor] = useState<ShoppingLine | null>(null);

  // Comments on single items (docs/Shopping_Plan.md §9): one request for badges and threads.
  const itemComments = useQuery({
    queryKey: ['itemComments', taskId],
    queryFn: () => listItemComments(taskId),
    // Optional extra: an older server without it answers with the list thread, filtered out below.
    retry: 1,
  });
  const commentsByLine = useMemo(() => {
    const map = new Map<string, Comment[]>();
    for (const c of itemComments.data ?? []) {
      if (!c.materialLineId) continue;
      map.set(c.materialLineId, [...(map.get(c.materialLineId) ?? []), c]);
    }
    return map;
  }, [itemComments.data]);
  const openComments = (item: ShoppingLine) => {
    if (task && !flattenTaskLines(task).some((l) => l.line._id === item.line._id)) {
      // Added offline and not saved yet: the server does not know its id.
      Alert.alert('Not saved yet', 'This item is still waiting for signal. Comment on it once it is saved.');
      return;
    }
    setCommentsFor(item);
    void itemComments.refetch();
  };

  useLayoutEffect(() => {
    navigation.setOptions({
      title: task?.title ?? 'Shopping',
      headerRight: () => (
        <TouchableOpacity
          onPress={() => navigation.navigate('TaskDetail', { taskId, fromShopping: true })}
          accessibilityRole="button"
          accessibilityLabel="Task details"
        >
          <Text style={styles.headerButton}>Details</Text>
        </TouchableOpacity>
      ),
    });
  }, [navigation, task?.title, taskId]);

  const allLines = useMemo(
    () => (task ? applyPendingOps(flattenTaskLines(task), outbox.ops, taskId) : []),
    [task, outbox.ops, taskId]
  );
  const stores = useMemo(() => storeChoices(storesOf(allLines), shopping.stores), [allLines, shopping.stores]);
  const activeStore = (storeFilter && stores.find((s) => sameStoreName(s, storeFilter))) || null;
  const savedStore = shopping.activeStore;
  const { locations } = shopping;
  const canUseStores = !!shopping.context?.canUseStores && photoAccess.canUpdateStatus;
  const claimed = canAssign && anyAssigned(allLines.map((l) => l.line));
  const activeGroupBy: GroupBy = groupBy === 'assignee' && !canAssign ? 'category' : groupBy;
  const visible = useMemo(
    () =>
      filterByAssignee(linesForStore(allLines, activeStore), claimed && justMine ? 'mine' : 'all', currentUserId),
    [allLines, activeStore, claimed, justMine, currentUserId]
  );
  const grouped = useMemo(
    () =>
      sectionsForStore(visible, activeGroupBy, savedStore, locations, {
        currentUserId,
        nameOf: (id) => members.find((m) => m.userId === id)?.name ?? null,
      }),
    [visible, activeGroupBy, savedStore, locations, currentUserId, members]
  );

  // Opt-in, on the phone only: pick the saved store the phone is at when shopping mode opens.
  const autoMatched = useRef(false);
  useEffect(() => {
    if (autoMatched.current || !shopping.matchByLocation || storeFilter || shopping.stores.length === 0) return;
    autoMatched.current = true;
    shopping
      .detectStore()
      .then((store) => {
        if (store) setStoreFilter(store.name);
      })
      .catch(() => undefined);
  }, [shopping, storeFilter]);

  const neededKeys = useMemo(
    () => new Set(allLines.filter((l) => (l.line.status ?? 'needed') === 'needed').map((l) => itemKeyOf(l.line.description))),
    [allLines]
  );
  const suggestions = useMemo(
    () => (shopping.context?.suggestions ?? []).filter((s) => !neededKeys.has(s.itemKey)),
    [shopping.context, neededKeys]
  );
  const allStaples = shopping.context?.staples ?? [];
  const missingStaples = useMemo(() => staplesToAdd(allStaples, allLines), [allStaples, allLines]);
  const totals = useMemo(() => shoppingTotals(visible.map((l) => l.line)), [visible]);

  const pendingForTask = outbox.ops.filter((o) => o.taskId === taskId).length;
  const failuresForTask = outbox.failures.filter((f) => f.op.taskId === taskId);

  const sections: Section[] = [
    ...grouped.needed.map((s) => ({
      key: `n:${s.title}`,
      title: s.find && activeStore ? `${s.title} · no spot at ${activeStore}` : s.title,
      data: s.data,
      find: s.find,
    })),
    ...(grouped.inCart.length
      ? [{ key: 'cart', title: `In cart (${grouped.inCart.length})`, data: showCart ? grouped.inCart : [], collapsible: true, collapsed: !showCart }]
      : []),
    ...(grouped.setAside.length
      ? [{ key: 'aside', title: `On hand / skipped (${grouped.setAside.length})`, data: showSetAside ? grouped.setAside : [], collapsible: true, collapsed: !showSetAside }]
      : []),
  ];

  const setStatus = (item: ShoppingLine, status: ItemStatus, actualUnitPrice?: number) => {
    void actions.patch(
      item.line._id,
      {
        status,
        ...(status === 'purchased' ? { purchasedAt: new Date().toISOString() } : {}),
        ...(actualUnitPrice !== undefined ? { actualUnitPrice } : {}),
      },
      item.path
    );
  };

  /** After a check-off: one optional "Where was it?" when this store has no spot for it yet. */
  const maybeAskWhere = (item: ShoppingLine) => {
    if (
      shouldAskWhere({
        enabled: shopping.askWhere,
        storeId: activeStore,
        canRecord: canUseStores,
        locations,
        description: item.line.description,
      })
    ) {
      setWhereFor(item);
    }
  };

  const setAssignee = (item: ShoppingLine, assigneeId: string | null) => {
    void actions.patch(item.line._id, { assigneeId }, item.path);
  };
  // Claim an unclaimed item for yourself (any role that can check off); take one from someone else only as an editor.
  const mayClaim = (item: ShoppingLine) =>
    canAssign &&
    Boolean(currentUserId) &&
    (item.line.status ?? 'needed') === 'needed' &&
    item.line.assigneeId !== currentUserId &&
    (photoAccess.canEdit || !item.line.assigneeId);

  const onTap = (item: ShoppingLine) => {
    const status = item.line.status ?? 'needed';
    if (status !== 'needed') {
      setStatus(item, 'needed');
    } else if (askPrice) {
      setPriceFor({ item, checkOff: true });
    } else {
      setStatus(item, 'purchased');
      maybeAskWhere(item);
    }
  };

  const saveWhere = async (input: StoreLocationInput) => {
    if (!activeStore) return;
    setExtrasBusy(true);
    try {
      await shopping.saveLocation(activeStore, input);
      setWhereFor(null);
    } catch (err) {
      Alert.alert('Could not save the spot', (err as Error).message);
    } finally {
      setExtrasBusy(false);
    }
  };

  const runExtra = async (label: string, work: () => Promise<unknown>) => {
    setExtrasBusy(true);
    try {
      await work();
    } catch (err) {
      Alert.alert(label, (err as Error).message);
    } finally {
      setExtrasBusy(false);
    }
  };

  const addSuggestion = (s: CadenceSuggestion) => {
    void actions.add({
      description: s.description,
      quantity: s.quantity || 1,
      ...(s.unit ? { unit: s.unit } : {}),
      ...(s.category ? { category: s.category } : {}),
      ...((activeStore ?? s.store) ? { store: activeStore ?? s.store } : {}),
    });
  };

  const addStaples = (ids?: string[]) =>
    void runExtra('Could not add usual items', async () => {
      const result = await addShoppingStaples(taskId, ids);
      queryClient.setQueryData<Task>(['task', taskId], result.task);
    });

  const saveAsStaples = () =>
    void runExtra('Could not save usual items', async () => {
      const needed = allLines.filter((l) => (l.line.status ?? 'needed') === 'needed');
      await setShoppingStaples(
        taskId,
        needed.map((l) => ({
          description: l.line.description,
          quantity: l.line.quantity,
          ...(l.line.unit ? { unit: l.line.unit } : {}),
          ...(l.line.category ? { category: l.line.category } : {}),
          ...(l.line.store ? { store: l.line.store } : {}),
        }))
      );
      await shopping.refreshContext();
    });

  const imHere = () => {
    if (!activeStore) return;
    void runExtra('Could not save the store position', async () => {
      const ok = await shopping.markHere(activeStore);
      Alert.alert(
        ok ? 'Saved' : 'Location not allowed',
        ok
          ? `${activeStore} will be picked when you open shopping mode here (if "Pick store by location" is on).`
          : 'Allow location access in Settings to save where this store is.'
      );
    });
  };

  const submitQuickAdd = () => {
    const items = parseShoppingList(quickAdd);
    if (items.length === 0) return;
    for (const item of items) {
      void actions.add({
        description: item.description,
        quantity: item.quantity,
        ...(item.unit ? { unit: item.unit } : {}),
        ...(activeStore ? { store: activeStore } : {}),
      });
    }
    setQuickAdd('');
  };

  const onDelete = (item: ShoppingLine) => {
    Alert.alert('Remove item', `Remove "${item.line.description}" from the list?`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Remove', style: 'destructive', onPress: () => void actions.remove(item.line._id, item.path) },
    ]);
  };

  const onSaveEdit = (item: ShoppingLine, values: ShoppingEditValues) => {
    // Only what changed: executors may change the price paid but not the rest.
    const patch = editPatch(item.line, values);
    if (Object.keys(patch).length > 0) void actions.patch(item.line._id, patch, item.path);
    setEditing(null);
  };

  const takeItemPhoto = (item: ShoppingLine) => {
    // A shot of what was bought; before that, editors can add a reference ("get this one").
    const role = item.line.status === 'purchased' ? 'purchased' : photoAccess.canEdit ? 'reference' : null;
    if (!role) {
      Alert.alert('Photo of it', 'Put the item in the cart first, then take its photo.');
      return;
    }
    // After the sheet has gone, so the camera is not presented over a closing modal.
    setTimeout(
      () => askAndCapture({ taskId, role, subtaskPath: item.path, materialLineId: item.line._id }, 'Photo of it'),
      400
    );
  };

  const finishTrip = useMutation({
    mutationFn: async () => {
      await flushShoppingOutbox();
      if (shoppingOutbox.ops.some((o) => o.taskId === taskId)) {
        throw new Error('Some changes are still waiting for signal. Try again once they are saved.');
      }
      // Finishing removes bought lines; an item photo still queued would then have no line to go to.
      const photos = getPhotoOutbox();
      await photos.flush({ force: true }).catch(() => undefined);
      if (photos.entries().some((e) => e.taskId === taskId && e.materialLineId && !e.failed)) {
        throw new Error('Some item photos are still waiting for signal. Try again once they are uploaded.');
      }
      return finishShoppingTrip(taskId, activeStore ? { store: activeStore } : {});
    },
    onSuccess: (result) => {
      if (result?.task) queryClient.setQueryData<Task>(['task', taskId], result.task);
      void queryClient.invalidateQueries({ queryKey: ['task', taskId] });
      void queryClient.invalidateQueries({ queryKey: ['tasks'] });
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
      // The trip taught the store's walking order and the cadence suggestions.
      void shopping.refreshContext();
      // Comments on the finished items moved to the trip history.
      void queryClient.invalidateQueries({ queryKey: ['itemComments', taskId] });
      setShowCart(false);
      setShowSetAside(false);
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 404 && err.message === 'Not found') {
        // The server's catch-all 404 (src/middleware notFoundHandler), not "Task not found":
        // it predates the finish-trip endpoint (docs/Shopping_Plan.md §3.4).
        setFinishSupported(false);
        Alert.alert('Not available', 'This QTask server does not support finishing a trip yet.');
        return;
      }
      Alert.alert('Could not finish trip', (err as Error).message);
    },
  });

  const confirmFinish = () => {
    Alert.alert(
      'Finish trip',
      `Record this trip (${grouped.inCart.length} bought, ${formatMoney(totals.spent)}) and clear bought and skipped items? Items still needed stay on the list.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Finish', onPress: () => finishTrip.mutate() },
      ]
    );
  };

  if (isLoading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator />
      </View>
    );
  }
  if (error || !task) {
    return (
      <View style={styles.center}>
        <Text style={styles.error}>{(error as Error | null)?.message ?? 'Task not found'}</Text>
      </View>
    );
  }

  const canFinish = finishSupported && (grouped.inCart.length > 0 || grouped.setAside.length > 0);

  return (
    <View style={styles.container}>
      <View style={styles.quickAddRow}>
        <TextInput
          style={styles.quickAddInput}
          placeholder="Add items: 2 kg apples, milk x2"
          value={quickAdd}
          onChangeText={setQuickAdd}
          onSubmitEditing={submitQuickAdd}
          returnKeyType="done"
          blurOnSubmit={false}
          accessibilityLabel="Quick add items"
        />
        <TouchableOpacity
          style={[styles.addButton, !quickAdd.trim() && styles.disabled]}
          disabled={!quickAdd.trim()}
          onPress={submitQuickAdd}
          accessibilityRole="button"
          accessibilityLabel="Add items"
        >
          <Text style={styles.addButtonText}>Add</Text>
        </TouchableOpacity>
      </View>

      <View style={styles.controls}>
        <View style={styles.segment}>
          {(canAssign ? (['category', 'store', 'assignee'] as const) : (['category', 'store'] as const)).map((g) => (
            <TouchableOpacity
              key={g}
              style={[styles.segmentItem, activeGroupBy === g && styles.segmentActive]}
              onPress={() => setGroupBy(g)}
              accessibilityRole="radio"
              accessibilityState={{ selected: activeGroupBy === g }}
              accessibilityLabel={g === 'assignee' ? 'Group by who is getting it' : `Group by ${g}`}
            >
              <Text style={[styles.segmentText, activeGroupBy === g && styles.segmentTextActive]}>
                {g === 'category' ? 'Aisle' : g === 'store' ? 'Store' : 'Who'}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
        {claimed && (
          <TouchableOpacity
            style={[styles.chip, justMine && styles.chipActive]}
            onPress={() => setJustMine((v) => !v)}
            accessibilityRole="switch"
            accessibilityState={{ checked: justMine }}
            accessibilityLabel="Show only what I am getting"
          >
            <Text style={[styles.chipText, justMine && styles.chipTextActive]}>Just mine</Text>
          </TouchableOpacity>
        )}
        <TouchableOpacity
          style={[styles.chip, askPrice && styles.chipActive]}
          onPress={() => setAskPrice((v) => !v)}
          accessibilityRole="switch"
          accessibilityState={{ checked: askPrice }}
          accessibilityLabel="Ask for price on check-off"
        >
          <Text style={[styles.chipText, askPrice && styles.chipTextActive]}>Ask price</Text>
        </TouchableOpacity>
      </View>

      {stores.length > 0 && (
        <View style={styles.storeRow}>
          {[null, ...stores].map((s) => (
            <TouchableOpacity
              key={s ?? '__all'}
              style={[styles.chip, activeStore === s && styles.chipActive]}
              onPress={() => setStoreFilter(s)}
              accessibilityRole="radio"
              accessibilityState={{ selected: activeStore === s }}
              accessibilityLabel={s ? `Only ${s}` : 'All stores'}
            >
              <Text style={[styles.chipText, activeStore === s && styles.chipTextActive]}>{s ?? 'All stores'}</Text>
            </TouchableOpacity>
          ))}
        </View>
      )}

      {activeStore && canUseStores && (
        <View style={styles.storeBar}>
          <Text style={styles.storeBarText} numberOfLines={1}>
            {savedStore?.categoryOrder.length ? 'Walking order at ' : 'At '}
            <Text style={styles.strong}>{activeStore}</Text>
          </Text>
          <TouchableOpacity
            style={styles.chip}
            disabled={extrasBusy}
            onPress={imHere}
            accessibilityRole="button"
            accessibilityLabel={`I'm here now at ${activeStore}`}
          >
            <Text style={styles.chipText}>I'm here now</Text>
          </TouchableOpacity>
        </View>
      )}
      {canUseStores && (
        <View style={styles.toggles}>
          <View style={styles.toggle}>
            <Text style={styles.toggleText}>Ask where it was</Text>
            <Switch value={shopping.askWhere} onValueChange={shopping.setAskWhere} accessibilityLabel="Ask where it was" />
          </View>
          <View style={styles.toggle}>
            <Text style={styles.toggleText}>Pick store by location</Text>
            <Switch
              value={shopping.matchByLocation}
              onValueChange={(on) => {
                shopping.setMatchByLocation(on);
                if (on) {
                  autoMatched.current = true;
                  void shopping
                    .detectStore()
                    .then((store) => store && setStoreFilter(store.name))
                    .catch(() => undefined);
                }
              }}
              accessibilityLabel="Pick the store by location, on this phone only"
            />
          </View>
        </View>
      )}

      <ShoppingExtras
        suggestions={shopping.context?.canEditStaples ? suggestions : []}
        staples={missingStaples}
        totalStaples={allStaples.length}
        canEditStaples={!!shopping.context?.canEditStaples}
        busy={extrasBusy}
        onAddSuggestion={addSuggestion}
        onDismissSuggestion={(s) =>
          void runExtra('Could not dismiss', async () => {
            await dismissShoppingSuggestion(taskId, s.description);
            await shopping.refreshContext();
          })
        }
        onAddStaples={addStaples}
        onSaveAsStaples={saveAsStaples}
      />

      <View style={styles.totals} accessibilityRole="summary">
        <Text style={styles.totalsMain}>
          In cart {formatMoney(totals.spent)}
          {totals.spent !== totals.spentEstimate ? ` (est. ${formatMoney(totals.spentEstimate)})` : ''}
        </Text>
        <Text style={styles.totalsMeta}>
          Left ~{formatMoney(totals.remaining)} · {totals.satisfied}/{totals.total} done
        </Text>
      </View>

      {pendingForTask > 0 && (
        <Text style={styles.pendingBanner} accessibilityRole="text">
          {pendingForTask} change{pendingForTask === 1 ? '' : 's'} waiting to sync
        </Text>
      )}
      {failuresForTask.length > 0 && (
        <TouchableOpacity
          style={styles.failureBanner}
          onPress={() => void shoppingOutbox.clearFailures()}
          accessibilityRole="button"
          accessibilityLabel="Dismiss sync errors"
        >
          <Text style={styles.failureText}>
            {failuresForTask.length} change{failuresForTask.length === 1 ? '' : 's'} could not be saved:{' '}
            {failuresForTask[failuresForTask.length - 1]!.message}. Tap to dismiss.
          </Text>
        </TouchableOpacity>
      )}

      <SectionList
        sections={sections}
        keyExtractor={(item) => item.line._id}
        onRefresh={() => {
          void flushShoppingOutbox();
          void refetch();
        }}
        refreshing={isRefetching}
        contentContainerStyle={styles.list}
        stickySectionHeadersEnabled={false}
        ListEmptyComponent={
          <View style={styles.center}>
            <Text style={styles.empty}>Nothing on the list. Add items above.</Text>
          </View>
        }
        renderSectionHeader={({ section }) => {
          const s = section as Section;
          if (!s.collapsible) return <Text style={[styles.sectionHeader, s.find && styles.findHeader]}>{s.title}</Text>;
          return (
            <TouchableOpacity
              onPress={() => (s.key === 'cart' ? setShowCart((v) => !v) : setShowSetAside((v) => !v))}
              accessibilityRole="button"
              accessibilityState={{ expanded: !s.collapsed }}
              accessibilityLabel={`${s.collapsed ? 'Show' : 'Hide'} ${s.title}`}
            >
              <Text style={styles.sectionHeader}>
                {s.collapsed ? '▸' : '▾'} {s.title}
              </Text>
            </TouchableOpacity>
          );
        }}
        renderItem={({ item }) => (
          <ShoppingItemRow
            item={item}
            showStore={activeGroupBy === 'category' && !activeStore}
            location={savedStore ? locationText(locations, item.line.description) : undefined}
            assigneeName={activeGroupBy === 'assignee' ? null : nameOf(item.line.assigneeId)}
            onPress={() => onTap(item)}
            onMenu={() => setMenuFor(item)}
            commentCount={commentsByLine.get(item.line._id)?.length ?? 0}
            onComments={() => openComments(item)}
          />
        )}
        ListFooterComponent={
          canFinish ? (
            <View>
              {photoAccess.canUpdateStatus && (
                <PhotoCaptureButton taskId={taskId} role="receipt" label="Receipt photo" style={styles.receiptButton} />
              )}
              <ReadReceiptButton taskId={taskId} access={photoAccess} />
              <TouchableOpacity
                style={[styles.finishButton, finishTrip.isPending && styles.disabled]}
                disabled={finishTrip.isPending}
                onPress={confirmFinish}
                accessibilityRole="button"
                accessibilityLabel="Finish trip"
              >
                <Text style={styles.finishText}>{finishTrip.isPending ? 'Finishing…' : 'Finish trip'}</Text>
              </TouchableOpacity>
            </View>
          ) : null
        }
      />

      <ShoppingItemActions
        item={menuFor}
        onClose={() => setMenuFor(null)}
        onStatus={(item, status) => setStatus(item, status)}
        onPrice={(item) => setPriceFor({ item, checkOff: false })}
        onEdit={(item) => setEditing(item)}
        onDelete={onDelete}
        onPhoto={photoAccess.canUpdateStatus ? takeItemPhoto : undefined}
        onClaim={menuFor && photoAccess.canUpdateStatus && mayClaim(menuFor) ? (item) => setAssignee(item, currentUserId!) : undefined}
        onRelease={
          menuFor && currentUserId && menuFor.line.assigneeId === currentUserId ? (item) => setAssignee(item, null) : undefined
        }
        onComments={openComments}
        commentCount={menuFor ? commentsByLine.get(menuFor.line._id)?.length ?? 0 : 0}
      />
      <ItemCommentsModal
        item={commentsFor}
        comments={commentsFor ? commentsByLine.get(commentsFor.line._id) ?? [] : []}
        loading={itemComments.isFetching}
        currentUserId={currentUserId}
        canComment={photoAccess.canUpdateStatus}
        canModerate={photoAccess.canEdit}
        onClose={() => setCommentsFor(null)}
        onSend={async (item, body, parentId) => {
          await createItemComment(taskId, { materialLineId: item.line._id, subtaskPath: item.path, body, parentId });
          await itemComments.refetch();
        }}
        onDelete={async (comment) => {
          await deleteComment(taskId, comment._id);
          await itemComments.refetch();
        }}
      />
      <PriceModal
        item={priceFor?.item ?? null}
        checkOff={priceFor?.checkOff ?? false}
        onClose={() => setPriceFor(null)}
        onSubmit={(item, price) => {
          if (priceFor?.checkOff) {
            setStatus(item, 'purchased', price);
            maybeAskWhere(item);
          } else void actions.patch(item.line._id, { actualUnitPrice: price ?? null }, item.path);
          setPriceFor(null);
        }}
      />
      <WhereWasItModal
        item={whereFor}
        storeName={activeStore ?? ''}
        busy={extrasBusy}
        onSkip={() => setWhereFor(null)}
        onSave={(input) => void saveWhere(input)}
      />
      <ShoppingEditModal
        item={editing}
        members={photoAccess.canEdit ? members : []}
        currentUserId={currentUserId}
        onClose={() => setEditing(null)}
        onSave={onSaveEdit}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#fff' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  error: { color: '#c0392b' },
  empty: { color: '#888' },
  headerButton: { color: '#2563eb', fontSize: 16 },
  quickAddRow: { flexDirection: 'row', padding: 12, gap: 8, borderBottomWidth: 1, borderBottomColor: '#eee' },
  quickAddInput: {
    flex: 1,
    borderWidth: 1,
    borderColor: '#ccc',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 12,
    fontSize: 16,
  },
  addButton: { backgroundColor: '#2563eb', borderRadius: 10, paddingHorizontal: 18, justifyContent: 'center' },
  addButtonText: { color: '#fff', fontWeight: '600', fontSize: 16 },
  disabled: { opacity: 0.5 },
  controls: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 12, paddingTop: 10 },
  segment: { flexDirection: 'row', backgroundColor: '#f1f1f4', borderRadius: 10, padding: 2 },
  segmentItem: { paddingVertical: 8, paddingHorizontal: 16, borderRadius: 8 },
  segmentActive: { backgroundColor: '#fff' },
  segmentText: { color: '#555', fontWeight: '500' },
  segmentTextActive: { color: '#111' },
  storeBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, paddingHorizontal: 12, paddingTop: 10 },
  storeBarText: { flex: 1, color: '#333' },
  strong: { fontWeight: '700' },
  toggles: { flexDirection: 'row', flexWrap: 'wrap', gap: 16, paddingHorizontal: 12, paddingTop: 6 },
  toggle: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  toggleText: { fontSize: 13, color: '#555' },
  findHeader: { color: '#b45309' },
  storeRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingHorizontal: 12, paddingTop: 10 },
  chip: { paddingVertical: 8, paddingHorizontal: 14, borderRadius: 16, backgroundColor: '#f5f5f7' },
  chipActive: { backgroundColor: '#2563eb' },
  chipText: { color: '#333', fontSize: 14 },
  chipTextActive: { color: '#fff' },
  totals: { paddingHorizontal: 16, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#eee' },
  totalsMain: { fontSize: 18, fontWeight: '600' },
  totalsMeta: { fontSize: 13, color: '#666', marginTop: 2 },
  pendingBanner: { backgroundColor: '#fef3c7', color: '#92400e', paddingHorizontal: 16, paddingVertical: 6, fontSize: 13 },
  failureBanner: { backgroundColor: '#fee2e2', paddingHorizontal: 16, paddingVertical: 8 },
  failureText: { color: '#991b1b', fontSize: 13 },
  list: { paddingHorizontal: 12, paddingBottom: 32, flexGrow: 1 },
  sectionHeader: { fontSize: 13, fontWeight: '700', color: '#666', textTransform: 'uppercase', marginTop: 16, marginBottom: 6 },
  receiptButton: { marginTop: 24, alignSelf: 'center' },
  finishButton: { marginTop: 12, backgroundColor: '#16a34a', borderRadius: 12, paddingVertical: 16, alignItems: 'center' },
  finishText: { color: '#fff', fontWeight: '700', fontSize: 17 },
});
