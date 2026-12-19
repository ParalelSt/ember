'use client';

import { DATA_SAVER_DESCRIPTION, DATA_SAVER_NAME, useDataSaverControls } from '@/hooks/useDataSaverControls';
import { SwitchRow } from '@/components/settings/AutoCacheSettings';

export { DATA_SAVER_DESCRIPTION, DATA_SAVER_NAME, useDataSaverControls };

/** Settings > Downloads on a phone: the Data saver switch, where it applies. */
export function DataSaverSwitch() {
  const c = useDataSaverControls();
  if (!c) return null;
  return (
    <div data-testid="data-saver-setting">
      <SwitchRow name={DATA_SAVER_NAME} description={DATA_SAVER_DESCRIPTION} on={c.on} onToggle={c.toggle} />
    </div>
  );
}
