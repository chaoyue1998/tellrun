export function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  fallbackMessage?: string,
): Promise<T> {
  const reason = () =>
    fallbackMessage === undefined ? signal.reason : (signal.reason ?? new Error(fallbackMessage));
  if (signal.aborted) return Promise.reject(reason());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(reason());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
