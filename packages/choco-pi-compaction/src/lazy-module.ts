export function lazyModule<T>(load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  const forget = (loading: Promise<T>): void => {
    if (pending === loading) pending = undefined;
  };
  return () => {
    if (pending !== undefined) return pending;
    const loading = load();
    pending = loading;
    loading.then(undefined, () => {
      forget(loading);
    });
    return loading;
  };
}
