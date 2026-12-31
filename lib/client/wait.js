export const cancelled = (signal) =>
  signal?.reason || Object.assign(new Error('Torrent operation cancelled'), { code: 'CANCELLED' });
// Abort one caller without cancelling an operation shared with another caller.
// The underlying promise is always observed after cancellation.
export function waitFor(promise, signal) {
  if (signal?.aborted) {
    void promise.catch(() => {});
    return Promise.reject(cancelled(signal));
  }
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => {
      cleanup();
      reject(cancelled(signal));
    };
    const cleanup = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
    if (signal.aborted) abort();
  });
}
