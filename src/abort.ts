/** Cancelling operations with an AbortSignal. */

/** Options of an operation that an AbortSignal can cancel. */
export interface RequestOptions {
  /**
   * Cancels the operation: its promise rejects at once with the signal's reason, and it sends no further request. A
   * request already sent is still answered by the PLC, so a write may have been carried out. The connection stays
   * usable.
   */
  signal?: AbortSignal;
}

/** The outcome of FN, or a rejection with the reason of SIGNAL as soon as it aborts. */
export async function abortable<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  if (signal === undefined) return fn();
  signal.throwIfAborted();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([fn(), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
