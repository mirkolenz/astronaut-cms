/** Cache a derived value for as long as its key is reachable. */
export function weakMemo<K extends object, V extends object | string>(
  derive: (key: K) => V,
): (key: K) => V {
  const cache = new WeakMap<K, V>();

  return (key) => {
    const cached = cache.get(key);

    if (cached !== undefined) return cached;

    const value = derive(key);

    cache.set(key, value);

    return value;
  };
}

/** What `load` answers for `key`, loaded at most once into `cache`. A failure is dropped, so the next caller retries. */
export function memoized<K, V>(
  cache: Map<K, Promise<V>>,
  key: K,
  load: () => Promise<V>,
): Promise<V> {
  const cached = cache.get(key);

  if (cached) return cached;

  const pending = load().catch((error: unknown): never => {
    if (cache.get(key) === pending) cache.delete(key);

    throw error;
  });

  cache.set(key, pending);

  return pending;
}
