export function isDemoMode(): boolean {
  if (import.meta.env.VITE_DEMO === '1') return true;
  // DECISION: `?demo` is a local-development convenience only. In a production bundle it would
  // let anyone swap the real console for the mock API (and overwrite the tab's admin token with
  // the demo placeholder), so it is gated on the Vite dev server. The published Pages demo sets
  // VITE_DEMO=1 at build time and does not depend on this branch.
  if (!import.meta.env.DEV) return false;
  return new URLSearchParams(window.location.search).has('demo');
}
