'use client';

import type { ReactNode } from 'react';
import dynamic from 'next/dynamic';
import { uiSwitch } from '@/components/providers/uiSwitch';
import { SettingsHeader, SettingsContent } from '@/components/settings/SettingsHeader';
import { BuildStamp } from '@/components/settings/BuildStamp';
import { AppUpdateCard } from '@/components/settings/AppUpdateCard';
import { SettingsFrame } from '@/components/settings/desktop/DesktopSettings';
import { UpdatesCard } from '@/components/settings/UpdatesCard';

function NewSettingsLayout({ children }: { children: ReactNode }) {
  return (
    <div>
      {/* Desktop (lg and up) draws its own menu layout (components/
          settings/desktop); phones and narrow windows keep this one. */}
      <SettingsFrame
        phone={
          <>
            <SettingsHeader />
            <SettingsContent>{children}</SettingsContent>
          </>
        }
        footer={
          <>
            {/* The Android app's updater: its version, where the update is, and
                Check for updates. Renders nothing outside the Android app. */}
            <AppUpdateCard />
            {/* Updates in the desktop app and an Android app that waits for a
                tap: versions, Check for updates, and Update when there is one.
                Renders nothing in a browser. */}
            <UpdatesCard />
            {/* Build stamp, NEXT_PUBLIC_APP_VERSION is inlined at build time
                (git SHA + build date, see next.config.ts). Inside the desktop or
                phone app, that app's own version follows it. */}
            <div className="mt-section text-xs text-muted-foreground/60">
              <BuildStamp build={process.env.NEXT_PUBLIC_APP_VERSION ?? 'unknown'} />
            </div>
          </>
        }
        desktopFooter={
          <>
            <AppUpdateCard />
            <UpdatesCard row />
            <div className="text-xs text-muted-foreground/60">
              <BuildStamp build={process.env.NEXT_PUBLIC_APP_VERSION ?? 'unknown'} />
            </div>
          </>
        }
      />
    </div>
  );
}

/** The Classic look's Settings frame (docs/classic-look.md), loaded only
 *  on a device that chose it. A client switch, not a server one: every
 *  piece of either frame is a client component already. */
const LegacySettingsLayout = dynamic(() => import('@legacy/app/settings/layout'));

export default uiSwitch(NewSettingsLayout, LegacySettingsLayout);
