export const TASKPILOT_STORAGE_PREFIX = 'taskpilot_';

export function purgeTaskpilotStorage() {
  if (typeof window === 'undefined') return;
  const stores = [window.localStorage, window.sessionStorage];
  stores.forEach((store) => {
    if (!store) return;
    try {
      const keysToRemove = [];
      for (let i = 0; i < store.length; i++) {
        const key = store.key(i);
        if (key && key.startsWith(TASKPILOT_STORAGE_PREFIX)) {
          keysToRemove.push(key);
        }
      }
      keysToRemove.forEach((k) => {
        try {
          store.removeItem(k);
        } catch {
          // ignore
        }
      });
    } catch {
      // ignore
    }
  });
}

export async function performLogout({ logoutRequest, setUser, resetSession }) {
  try {
    await logoutRequest();
  } finally {
    setUser(null);
    purgeTaskpilotStorage();
    if (typeof resetSession === 'function') {
      resetSession({ full: true });
    }
  }
}
