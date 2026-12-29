const eventName = 'trantor:live-seen';
type Seen = { base: string; project: string; id: string; rev?: number };
export function publishLiveSeen(value: Seen) { window.dispatchEvent(new CustomEvent<Seen>(eventName, { detail: value })); }
export function watchLiveSeen(receive: (value: Seen) => void) {
  // SAFETY: only the successful signed acknowledgement in api.ts emits this in-window event.
  const listener = (event: Event) => receive((event as CustomEvent<Seen>).detail);
  window.addEventListener(eventName, listener);
  return () => window.removeEventListener(eventName, listener);
}
