/**
 * Stores in shopping mode (docs/Shopping_Plan.md Phases 4 and 7): the list's shopping context
 * (saved stores, suggestions, usual items), the chosen store's remembered spots, and opt-in
 * on-device store matching. The phone's position is only ever compared with saved stores here;
 * it is sent to the server only when the user taps "I'm here now".
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { indexLocations, type Store, type StoreLocationInput } from '@qtask/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as Location from 'expo-location';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ApiError,
  getShoppingContext,
  getStoreLocations,
  resolveShoppingStore,
  saveStoreLocation,
  setStoreHere,
} from '../api/client';
import { findStore, matchStoreAt } from './storeView';

const GEO_MATCH_KEY = 'qtask.shopping.matchStoreByLocation';
const ASK_WHERE_KEY = 'qtask.shopping.askWhere';

async function currentPosition(): Promise<Location.LocationObject | null> {
  const permission = await Location.requestForegroundPermissionsAsync();
  if (permission.status !== 'granted') return null;
  return Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
}

function useStoredFlag(key: string, initial: boolean): [boolean, (next: boolean) => void] {
  const [value, setValue] = useState(initial);
  useEffect(() => {
    let live = true;
    void AsyncStorage.getItem(key).then((stored) => {
      if (live && stored !== null) setValue(stored === 'true');
    });
    return () => {
      live = false;
    };
  }, [key]);
  const update = useCallback(
    (next: boolean) => {
      setValue(next);
      void AsyncStorage.setItem(key, String(next));
    },
    [key]
  );
  return [value, update];
}

export function useShoppingStores(taskId: string, activeStoreName: string | null) {
  const queryClient = useQueryClient();
  const contextQuery = useQuery({
    queryKey: ['shoppingContext', taskId],
    queryFn: async () => {
      try {
        return await getShoppingContext(taskId);
      } catch (err) {
        // A server from before stores: shopping mode works as before.
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      }
    },
  });
  const context = contextQuery.data ?? null;
  const stores = context?.stores ?? [];
  const activeStore = useMemo(() => findStore(stores, activeStoreName), [stores, activeStoreName]);

  const locationsQuery = useQuery({
    queryKey: ['storeLocations', activeStore?._id],
    queryFn: () => getStoreLocations(activeStore!._id),
    enabled: !!activeStore,
  });
  const locations = useMemo(() => indexLocations(locationsQuery.data?.locations ?? []), [locationsQuery.data]);

  const [matchByLocation, setMatchByLocation] = useStoredFlag(GEO_MATCH_KEY, false);
  const [askWhere, setAskWhere] = useStoredFlag(ASK_WHERE_KEY, true);

  const refreshContext = useCallback(
    () => queryClient.invalidateQueries({ queryKey: ['shoppingContext', taskId] }),
    [queryClient, taskId]
  );

  /** The saved store the phone is at, worked out on the phone. Null if none or no permission. */
  const detectStore = useCallback(async (): Promise<Store | null> => {
    if (!stores.some((s) => s.geo)) return null;
    const position = await currentPosition();
    return position ? matchStoreAt(stores, position.coords) : null;
  }, [stores]);

  /** Saves the chosen store as a Store (created on first use) and returns it. */
  const ensureStore = useCallback(
    async (name: string): Promise<Store> => {
      const existing = findStore(stores, name);
      if (existing) return existing;
      const { store } = await resolveShoppingStore(taskId, name);
      await refreshContext();
      return store;
    },
    [stores, taskId, refreshContext]
  );

  /** "I'm here now": sends this one position to the server for the store. */
  const markHere = useCallback(
    async (name: string): Promise<boolean> => {
      const position = await currentPosition();
      if (!position) return false;
      const store = await ensureStore(name);
      await setStoreHere(store._id, {
        lat: position.coords.latitude,
        lng: position.coords.longitude,
        ...(position.coords.accuracy != null ? { accuracy: position.coords.accuracy } : {}),
      });
      await refreshContext();
      return true;
    },
    [ensureStore, refreshContext]
  );

  const saveLocation = useCallback(
    async (storeName: string, input: StoreLocationInput) => {
      const store = await ensureStore(storeName);
      await saveStoreLocation(store._id, input);
      await queryClient.invalidateQueries({ queryKey: ['storeLocations', store._id] });
    },
    [ensureStore, queryClient]
  );

  return {
    context,
    stores,
    activeStore,
    locations,
    refreshContext,
    matchByLocation,
    setMatchByLocation,
    askWhere,
    setAskWhere,
    detectStore,
    markHere,
    saveLocation,
  };
}
