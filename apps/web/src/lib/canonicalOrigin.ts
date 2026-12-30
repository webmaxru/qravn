/**
 * QRavn moved from qravn.isainative.dev to qravn.salnikov.no.
 *
 * The old hostname keeps serving this same build rather than answering with a
 * server-side redirect. A returning visitor's service worker re-fetches /sw.js
 * from the origin it was installed on, and browsers reject a redirected
 * service worker script, so a 301 there would freeze every earlier visitor on
 * whatever build their cache holds. Serving the new build lets each old service
 * worker update normally, and the page then hands itself over from here.
 *
 * Path, query and fragment travel unchanged, so a shared `#url=` link is still
 * assessed on arrival, on this device, and the fragment still never reaches a
 * server.
 *
 * Two cases stay where they are:
 *   offline    the canonical origin has nothing cached yet, so leaving would
 *              swap a working offline app for a browser error page;
 *   installed  leaving its own origin drops an installed app out of its window
 *              into a browser view, so the installed copy keeps working here.
 */

export const CANONICAL_ORIGIN = 'https://qravn.salnikov.no';

const LEGACY_HOSTNAMES: ReadonlySet<string> = new Set(['qravn.isainative.dev']);

export interface HandoverContext {
  location: Pick<Location, 'hostname' | 'pathname' | 'search' | 'hash'>;
  online: boolean;
  installed: boolean;
}

/** Where this page should move to, or null when it should stay. */
export function canonicalHandover({ location, online, installed }: HandoverContext): string | null {
  if (!LEGACY_HOSTNAMES.has(location.hostname)) return null;
  if (!online || installed) return null;
  return `${CANONICAL_ORIGIN}${location.pathname}${location.search}${location.hash}`;
}

const INSTALLED_DISPLAY_MODES = ['standalone', 'minimal-ui', 'fullscreen', 'window-controls-overlay'];

/** Whether this page is running as an installed app rather than in a browser tab. */
export function isInstalledApp(): boolean {
  // iOS home-screen apps report through navigator.standalone, not display-mode.
  if ((navigator as Navigator & { standalone?: boolean }).standalone === true) return true;
  if (typeof window.matchMedia !== 'function') return false;
  return INSTALLED_DISPLAY_MODES.some((mode) => window.matchMedia(`(display-mode: ${mode})`).matches);
}
