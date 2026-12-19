'use client';

import { useSyncExternalStore } from 'react';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { currentDataSaverEnv, dataSaverSupported } from '@/lib/dataSaver';

export const DATA_SAVER_NAME = 'Data saver';
export const DATA_SAVER_DESCRIPTION = 'Half the storage for downloads and cached songs, at slightly lower sound quality.';

const noopSubscribe = () => () => {};
const supportedHere = () => dataSaverSupported(currentDataSaverEnv());
const serverSnapshot = () => false;

/** The Data saver switch's state (lib/dataSaver), or null where the small
 *  copy would not play (the iPhone app, Safari, the desktop app): there the
 *  setting is not offered at all. Read after hydration, like the offline
 *  plugin's presence. */
export function useDataSaverControls() {
  const supported = useSyncExternalStore(noopSubscribe, supportedHere, serverSnapshot);
  const on = useSettingsStore((s) => s.dataSaver);
  const setOn = useSettingsStore((s) => s.setDataSaver);
  return supported ? { on, toggle: () => setOn(!on) } : null;
}
