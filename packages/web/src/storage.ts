/**
 * Browser storage that never throws: it can be unavailable (private mode, blocked site data), so failed reads
 * return null and failed writes are dropped. Use it only for conveniences that are fine to forget.
 * @param area The storage to wrap, read lazily so a blocked accessor throws inside the guard.
 */
export function safeStorage(area: () => Storage) {
  return {
    get(key: string): string | null {
      try {
        return area().getItem(key);
      } catch {
        return null;
      }
    },
    set(key: string, value: string): void {
      try {
        area().setItem(key, value);
      } catch {
        // Not remembering is fine.
      }
    },
  };
}

/** `localStorage` that never throws. */
export const localStore = safeStorage(() => localStorage);
/** `sessionStorage` that never throws. */
export const sessionStore = safeStorage(() => sessionStorage);
