/** Cache a derived value for as long as its key is reachable. */
export function weakMemo<K extends object, V extends object>(derive: (key: K) => V): (key: K) => V {
  const cache = new WeakMap<K, V>();

  return (key) => {
    const cached = cache.get(key);

    if (cached !== undefined) return cached;

    const value = derive(key);

    cache.set(key, value);

    return value;
  };
}
