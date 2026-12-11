/** The host's switch for the Android app's shell service worker
 *  (public/shell-sw.js): EMBER_SHELL_SW=off in the host's environment turns
 *  it off everywhere at the next start of the server. Anything else, or no
 *  value, leaves it on.
 *
 *  Two things read it: GET /api/version answers `shellSw`, and a page that
 *  hears "off" unregisters the worker and drops its snapshots
 *  (lib/shellSw/client.ts); proxy.ts answers /shell-sw.js with the kill-switch
 *  worker (public/shell-sw-kill.js), which removes it even when the page
 *  itself is too broken to run. */
export type ShellSwSwitch = 'on' | 'off';

export function shellSwSwitch(env: Record<string, string | undefined> = process.env): ShellSwSwitch {
  const raw = (env.EMBER_SHELL_SW ?? '').trim().toLowerCase();
  return raw === 'off' || raw === '0' || raw === 'false' ? 'off' : 'on';
}
