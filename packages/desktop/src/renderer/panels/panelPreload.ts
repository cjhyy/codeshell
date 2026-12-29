// Only invalidations travel between windows. Main owns each checked preference.
const subscribers = new Set<() => void>();
let revision = 0;
const changeKey = "codeshell.panelPreload.changed.v1";
function notify() {
  revision++;
  for (const subscriber of subscribers) subscriber();
}
function storage(event: StorageEvent) {
  if (event.key === changeKey) notify();
}
export function subscribePreloadChanges(subscriber: () => void) {
  if (!subscribers.size) window.addEventListener("storage", storage);
  subscribers.add(subscriber);
  return () => {
    subscribers.delete(subscriber);
    if (!subscribers.size) window.removeEventListener("storage", storage);
  };
}
export const preloadRevision = () => revision;
export function preloadChanged() {
  notify();
  try {
    localStorage.setItem(changeKey, String(Date.now()));
  } catch {
    /* local notifications still work */
  }
}
