import { Cache } from "@raycast/api";
import { useState, useEffect, useCallback, useRef } from "react";

// Types
export interface QueryOptions<T> {
  staleTime?: number; // Time in ms before data is considered stale
  cacheTime?: number; // Time in ms to keep data in cache after last use
  enabled?: boolean;
  refetchOnMount?: boolean;
  onSuccess?: (data: T) => void;
  onError?: (error: Error) => void;
}

export interface QueryResult<T> {
  data: T | undefined;
  isLoading: boolean;
  isError: boolean;
  error: Error | null;
  isStale: boolean;
  refetch: () => Promise<void>;
  remove: () => void;
}

interface CacheEntry<T> {
  data: T;
  timestamp: number;
  staleTime: number;
  cacheTime: number;
}

interface QueryState<T> {
  data?: T;
  error?: Error | undefined;
  isLoading: boolean;
  timestamp: number;
  staleTime: number;
  cacheTime: number;
  subscribers: Set<() => void>;
  promise?: Promise<T>;
}

type JsonSerializable = 
  | string
  | number
  | boolean
  | null
  | JsonSerializable[]
  | { [key: string]: JsonSerializable };

// Cache wrapper with TTL support
class TTLCache {
  private cache: Cache;
  
  constructor() {
    this.cache = new Cache();
  }

  get<T = JsonSerializable>(key: string): T | null {
    try {
      const cached = this.cache.get(key);
      if (!cached) return null;

      const entry: CacheEntry<T> = JSON.parse(cached);
      const now = Date.now();
      
      // Check if entry is expired
      if (now - entry.timestamp > entry.cacheTime) {
        this.cache.remove(key);
        return null;
      }

      return entry.data;
    } catch {
      return null;
    }
  }

  set<T = JsonSerializable>(
    key: string, 
    data: T, 
    staleTime: number = 5 * 60 * 1000, // 5 minutes default
    cacheTime: number = 10 * 60 * 1000  // 10 minutes default
  ): void {
    const entry: CacheEntry<T> = {
      data,
      timestamp: Date.now(),
      staleTime,
      cacheTime,
    };

    try {
      this.cache.set(key, JSON.stringify(entry));
    } catch (error) {
      console.warn("Failed to cache data:", error);
    }
  }

  remove(key: string): boolean {
    try {
      return this.cache.remove(key);
    } catch (error) {
      console.warn("Failed to remove cached data:", error);
      return false;
    }
  }

  isStale(key: string): boolean {
    try {
      const cached = this.cache.get(key);
      if (!cached) return true;

      const entry: CacheEntry<any> = JSON.parse(cached);
      const now = Date.now();
      
      return now - entry.timestamp > entry.staleTime;
    } catch {
      return true;
    }
  }
}

// Query client
class QueryClient {
  private queries = new Map<string, QueryState<any>>();
  private persistentCache = new TTLCache();
  private gcInterval: NodeJS.Timeout;

  constructor() {
    // Garbage collection every 5 minutes
    this.gcInterval = setInterval(() => {
      this.cleanupStaleQueries();
    }, 5 * 60 * 1000);
  }

  private cleanupStaleQueries() {
    const now = Date.now();
    
    for (const [key, state] of this.queries.entries()) {
      // Remove queries that have no subscribers and are past their cache time
      if (
        state.subscribers.size === 0 && 
        now - state.timestamp > state.cacheTime
      ) {
        this.queries.delete(key);
      }
    }
  }

  async getQuery<T>(key: string): Promise<QueryState<T> | null> {
    // Check in-memory cache first
    let state = this.queries.get(key);
    
    if (!state) {
      // Try to restore from persistent cache
      const cachedData = await this.persistentCache.get<T>(key);
      if (cachedData !== null) {
        const isStale = await this.persistentCache.isStale(key);
        state = {
          data: cachedData,
          isLoading: false,
          timestamp: Date.now(),
          staleTime: 5 * 60 * 1000,
          cacheTime: 10 * 60 * 1000,
          subscribers: new Set(),
        };
        this.queries.set(key, state);
      }
    }

    return state || null;
  }

  setQuery<T>(
    key: string, 
    data: T, 
    options: { staleTime?: number; cacheTime?: number } = {}
  ) {
    const { staleTime = 5 * 60 * 1000, cacheTime = 10 * 60 * 1000 } = options;
    
    const state = this.queries.get(key) || {
      isLoading: false,
      timestamp: Date.now(),
      staleTime,
      cacheTime,
      subscribers: new Set(),
    };

    state.data = data;
    state.error = undefined;
    state.timestamp = Date.now();
    state.staleTime = staleTime;
    state.cacheTime = cacheTime;

    this.queries.set(key, state);

    // Persist to cache
    this.persistentCache.set(key, data, staleTime, cacheTime);

    // Notify subscribers
    state.subscribers.forEach(callback => callback());
  }

  setQueryError<T>(key: string, error: Error) {
    const state = this.queries.get(key);
    if (state) {
      state.error = error;
      state.isLoading = false;
      state.subscribers.forEach(callback => callback());
    }
  }

  setQueryLoading<T>(key: string, isLoading: boolean) {
    const state = this.queries.get(key) || {
      isLoading,
      timestamp: Date.now(),
      staleTime: 5 * 60 * 1000,
      cacheTime: 10 * 60 * 1000,
      subscribers: new Set(),
    };

    state.isLoading = isLoading;
    this.queries.set(key, state);
    
    state.subscribers.forEach(callback => callback());
  }

  subscribe<T>(key: string, callback: () => void) {
    const state = this.queries.get(key);
    if (state) {
      state.subscribers.add(callback);
      return () => state.subscribers.delete(callback);
    }
    return () => {};
  }

  removeQuery(key: string) {
    this.queries.delete(key);
    this.persistentCache.remove(key);
  }

  isQueryStale(key: string): boolean {
    const state = this.queries.get(key);
    if (!state) return true;
    
    const now = Date.now();
    return now - state.timestamp > state.staleTime;
  }

  destroy() {
    clearInterval(this.gcInterval);
    this.queries.clear();
  }
}

// Global client instance
const globalClient = new QueryClient();

// Query provider context (optional, for providing custom client)
import { createContext, useContext } from "react";

const QueryClientContext = createContext<QueryClient>(globalClient);

export function QueryClientProvider({ 
  client = globalClient, 
  children 
}: { 
  client?: QueryClient; 
  children: React.ReactNode;
}) {
  return (
    <QueryClientContext.Provider value={client}>
      {children}
    </QueryClientContext.Provider>
  );
}

function useQueryClient(): QueryClient {
  return useContext(QueryClientContext);
}

// Main useQuery hook
export function useQuery<T>(
  key: string | string[],
  queryFn: () => Promise<T>,
  options: QueryOptions<T> = {}
): QueryResult<T> {
  const {
    staleTime = 5 * 60 * 1000, // 5 minutes
    cacheTime = 10 * 60 * 1000, // 10 minutes
    enabled = true,
    refetchOnMount = true,
    onSuccess,
    onError,
  } = options;

  const client = useQueryClient();
  const queryKey = Array.isArray(key) ? key.join(":") : key;
  
  const [state, setState] = useState<{
    data?: T;
    isLoading: boolean;
    error?: Error;
    timestamp: number;
  }>({
    isLoading: false,
    timestamp: 0,
  });

  const mountedRef = useRef(true);
  const lastFetchRef = useRef<Promise<T> | null>(null);

  // Update component state when query state changes
  const updateState = useCallback(async () => {
    const queryState = await client.getQuery<T>(queryKey);
    
    if (!mountedRef.current) return;
    
    setState({
      data: queryState?.data,
      isLoading: queryState?.isLoading || false,
      error: queryState?.error,
      timestamp: queryState?.timestamp || 0,
    });
  }, [client, queryKey]);

  // Subscribe to query changes
  useEffect(() => {
    const unsubscribe = client.subscribe(queryKey, updateState);
    return unsubscribe;
  }, [client, queryKey, updateState]);

  // Fetch function
  const fetchData = useCallback(async (): Promise<void> => {
    if (!enabled) return;

    // Prevent concurrent fetches
    if (lastFetchRef.current) {
      try {
        await lastFetchRef.current;
        return;
      } catch {
        // Continue with new fetch if previous failed
      }
    }

    client.setQueryLoading(queryKey, true);

    const fetchPromise = queryFn();
    lastFetchRef.current = fetchPromise;

    try {
      const data = await fetchPromise;
      
      if (!mountedRef.current) return;
      
      client.setQuery(queryKey, data, { staleTime, cacheTime });
      onSuccess?.(data);
    } catch (error) {
      if (!mountedRef.current) return;
      
      const err = error instanceof Error ? error : new Error(String(error));
      client.setQueryError(queryKey, err);
      onError?.(err);
    } finally {
      lastFetchRef.current = null;
    }
  }, [queryKey, queryFn, enabled, staleTime, cacheTime, client, onSuccess, onError]);

  // Initial fetch and refetch logic
  useEffect(() => {
    let shouldFetch = enabled;

    if (shouldFetch && refetchOnMount) {
      // Check if data is stale
      const isStale = client.isQueryStale(queryKey);
      shouldFetch = isStale;
    }

    if (shouldFetch) {
      fetchData();
    } else {
      // Still update state with existing data
      updateState();
    }
  }, [enabled, refetchOnMount, fetchData, updateState, client, queryKey]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Remove query
  const remove = useCallback(() => {
    client.removeQuery(queryKey);
  }, [client, queryKey]);

  return {
    data: state.data,
    isLoading: state.isLoading,
    isError: !!state.error,
    error: state.error || null,
    isStale: client.isQueryStale(queryKey),
    refetch: fetchData,
    remove,
  };
}

// Utility hooks
export function useMutation<T, V = void>(
  mutationFn: (variables: V) => Promise<T>,
  options: {
    onSuccess?: (data: T, variables: V) => void;
    onError?: (error: Error, variables: V) => void;
    onSettled?: (data: T | undefined, error: Error | null, variables: V) => void;
  } = {}
) {
  const [state, setState] = useState<{
    data?: T;
    error?: Error;
    isLoading: boolean;
  }>({
    isLoading: false,
  });

  const mutate = useCallback(async (variables: V) => {
    setState(prev => ({ ...prev, isLoading: true, error: undefined }));

    try {
      const data = await mutationFn(variables);
      setState({ data, isLoading: false });
      options.onSuccess?.(data, variables);
      options.onSettled?.(data, null, variables);
      return data;
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      setState({ error: err, isLoading: false });
      options.onError?.(err, variables);
      options.onSettled?.(undefined, err, variables);
      throw err;
    }
  }, [mutationFn, options]);

  const reset = useCallback(() => {
    setState({ isLoading: false });
  }, []);

  return {
    ...state,
    isError: !!state.error,
    mutate,
    reset,
  };
}

// Multiple queries hook
export function useQueries<T extends readonly unknown[]>(
  queries: {
    [K in keyof T]: {
      queryKey: string | string[];
      queryFn: () => Promise<T[K]>;
      options?: QueryOptions<T[K]>;
    };
  }
): {
  [K in keyof T]: QueryResult<T[K]>;
} {
  const results = queries.map(({ queryKey, queryFn, options = {} }) => 
    useQuery(queryKey, queryFn, options)
  );
  
  return results as {
    [K in keyof T]: QueryResult<T[K]>;
  };
}

// Multiple mutations hook
export function useMutations<T extends readonly unknown[], V extends readonly unknown[] = T>(
  mutations: {
    [K in keyof T]: {
      mutationFn: (variables: V[K]) => Promise<T[K]>;
      options?: {
        onSuccess?: (data: T[K], variables: V[K]) => void;
        onError?: (error: Error, variables: V[K]) => void;
        onSettled?: (data: T[K] | undefined, error: Error | null, variables: V[K]) => void;
      };
    };
  }
) {
  const results = mutations.map(({ mutationFn, options = {} }) =>
    useMutation(mutationFn, options)
  );

  // Helper to execute all mutations with their respective variables
  const mutateAll = useCallback(async (variablesArray: V) => {
    const promises = results.map((mutation, index) => 
      mutation.mutate(variablesArray[index])
    );
    
    return Promise.allSettled(promises);
  }, [results]);

  // Helper to execute mutations in sequence
  const mutateSequential = useCallback(async (variablesArray: V) => {
    const results: Array<T[number] | Error> = [];
    
    for (let i = 0; i < mutations.length; i++) {
      try {
        const result = await results[i].mutate(variablesArray[i]);
        results.push(result);
      } catch (error) {
        results.push(error instanceof Error ? error : new Error(String(error)));
        break; // Stop on first error in sequential mode
      }
    }
    
    return results;
  }, [results, mutations.length]);

  // Combined loading state
  const isLoading = results.some(result => result.isLoading);
  
  // Combined error state
  const errors = results.map(result => result.error).filter(Boolean);
  const hasErrors = errors.length > 0;

  // Reset all mutations
  const resetAll = useCallback(() => {
    results.forEach(result => result.reset());
  }, [results]);

  return {
    mutations: results,
    mutateAll,
    mutateSequential,
    isLoading,
    isError: hasErrors,
    errors,
    resetAll,
  };
}

// Batch query utilities
export function useInfiniteQuery<T>(
  key: string | string[],
  queryFn: ({ pageParam }: { pageParam: unknown }) => Promise<T>,
  options: QueryOptions<T> & {
    getNextPageParam?: (lastPage: T, pages: T[]) => unknown;
    getPreviousPageParam?: (firstPage: T, pages: T[]) => unknown;
  } = {}
) {
  const [pages, setPages] = useState<T[]>([]);
  const [hasNextPage, setHasNextPage] = useState(true);
  const [hasPreviousPage, setHasPreviousPage] = useState(false);
  const [isFetchingNextPage, setIsFetchingNextPage] = useState(false);
  const [isFetchingPreviousPage, setIsFetchingPreviousPage] = useState(false);

  const queryKey = Array.isArray(key) ? key.join(":") : key;
  
  // Use regular query for the first page
  const firstPageQuery = useQuery(
    `${queryKey}:page:0`,
    () => queryFn({ pageParam: undefined }),
    {
      ...options,
      onSuccess: (data) => {
        setPages([data]);
        if (options.getNextPageParam) {
          const nextParam = options.getNextPageParam(data, [data]);
          setHasNextPage(nextParam !== undefined && nextParam !== null);
        }
        options.onSuccess?.(data);
      },
    }
  );

  const fetchNextPage = useCallback(async () => {
    if (!hasNextPage || isFetchingNextPage || !options.getNextPageParam) return;

    setIsFetchingNextPage(true);
    try {
      const currentPages = pages.length > 0 ? pages : firstPageQuery.data ? [firstPageQuery.data] : [];
      const lastPage = currentPages[currentPages.length - 1];
      const pageParam = options.getNextPageParam(lastPage, currentPages);
      
      if (pageParam === undefined || pageParam === null) {
        setHasNextPage(false);
        return;
      }

      const nextPage = await queryFn({ pageParam });
      const newPages = [...currentPages, nextPage];
      setPages(newPages);
      
      const nextPageParam = options.getNextPageParam(nextPage, newPages);
      setHasNextPage(nextPageParam !== undefined && nextPageParam !== null);
    } catch (error) {
      console.error('Error fetching next page:', error);
    } finally {
      setIsFetchingNextPage(false);
    }
  }, [hasNextPage, isFetchingNextPage, options.getNextPageParam, pages, firstPageQuery.data, queryFn]);

  const fetchPreviousPage = useCallback(async () => {
    if (!hasPreviousPage || isFetchingPreviousPage || !options.getPreviousPageParam) return;

    setIsFetchingPreviousPage(true);
    try {
      const currentPages = pages.length > 0 ? pages : firstPageQuery.data ? [firstPageQuery.data] : [];
      const firstPage = currentPages[0];
      const pageParam = options.getPreviousPageParam(firstPage, currentPages);
      
      if (pageParam === undefined || pageParam === null) {
        setHasPreviousPage(false);
        return;
      }

      const previousPage = await queryFn({ pageParam });
      const newPages = [previousPage, ...currentPages];
      setPages(newPages);
      
      const prevPageParam = options.getPreviousPageParam(previousPage, newPages);
      setHasPreviousPage(prevPageParam !== undefined && prevPageParam !== null);
    } catch (error) {
      console.error('Error fetching previous page:', error);
    } finally {
      setIsFetchingPreviousPage(false);
    }
  }, [hasPreviousPage, isFetchingPreviousPage, options.getPreviousPageParam, pages, firstPageQuery.data, queryFn]);

  // Flatten all pages data
  const data = useMemo(() => {
    const allPages = pages.length > 0 ? pages : (firstPageQuery.data ? [firstPageQuery.data] : []);
    return allPages.length > 0 ? allPages : undefined;
  }, [pages, firstPageQuery.data]);

  return {
    data,
    pages: data || [],
    isLoading: firstPageQuery.isLoading,
    isError: firstPageQuery.isError,
    error: firstPageQuery.error,
    isStale: firstPageQuery.isStale,
    refetch: firstPageQuery.refetch,
    fetchNextPage,
    fetchPreviousPage,
    hasNextPage,
    hasPreviousPage,
    isFetchingNextPage,
    isFetchingPreviousPage,
    remove: firstPageQuery.remove,
  };
}

// Query invalidation utilities
export function invalidateQueries(pattern: string | RegExp) {
  const client = globalClient;
  const queries = Array.from((client as any).queries.keys());
  
  const keysToInvalidate = queries.filter((key: string) => {
    if (typeof pattern === 'string') {
      return key.includes(pattern);
    }
    return pattern.test(key);
  });

  keysToInvalidate.forEach((key: string) => {
    client.removeQuery(key);
  });
}

export { globalClient as queryClient };