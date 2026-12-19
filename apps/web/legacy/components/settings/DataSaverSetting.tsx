'use client';

import { DATA_SAVER_DESCRIPTION, DATA_SAVER_NAME, useDataSaverControls } from '@/hooks/useDataSaverControls';
import { SwitchRow } from '@legacy/components/settings/AutoCacheSettings';

/** The Classic look's Data saver switch (the redesign's is
 *  components/settings/DataSaverSetting). */
export function DataSaverSwitch() {
  const c = useDataSaverControls();
  if (!c) return null;
  return (
    <div data-testid="data-saver-setting">
      <SwitchRow name={DATA_SAVER_NAME} description={DATA_SAVER_DESCRIPTION} on={c.on} onToggle={c.toggle} />
    </div>
  );
}
