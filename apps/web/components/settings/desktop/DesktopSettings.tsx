'use client';

import { useEffect, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { PageTitle } from '@/components/page/PageTitle';
import {
  ArtistIcon,
  DevicesIcon,
  DownloadIcon,
  InfoIcon,
  SettingsIcon as PluginsIcon,
  SlidersIcon,
  UploadIcon,
  type Icon,
} from '@/components/icons';
import { useSettingsDesktop } from '@/components/settings/useSettingsDesktop';
import { AppearanceEditor } from '@/components/settings/appearance/AppearanceEditor';
import { cn } from '@/lib/utils';
import { AccountSection } from './AccountSection';
import { DevicesSection } from './DevicesSection';
import { DownloadsSection } from './DownloadsSection';
import { HelpSection, PluginsSection } from './RowSections';
import { UploadsSection } from './UploadsSection';

/** A section of desktop Settings. Its id is its route segment
 *  (/settings/<id>), so links and the back arrow keep working. */
interface Section {
  id: string;
  label: string;
  icon: Icon;
  /** A wide editor of its own (Appearance's preview and inspector). */
  wide?: boolean;
  render: () => ReactNode;
}

/** The menu's sections. Nothing the app sidebar already has: What's new
 *  and Admin live there, and the phone's Library settings are split into
 *  Uploads (Transfer) and Account (Blocked songs). */
const SECTIONS: Section[] = [
  { id: 'profile', label: 'Account', icon: ArtistIcon, render: () => <AccountSection /> },
  { id: 'devices', label: 'Devices', icon: DevicesIcon, render: () => <DevicesSection /> },
  { id: 'appearance', label: 'Appearance', icon: SlidersIcon, wide: true, render: () => <AppearanceEditor rows /> },
  { id: 'plugins', label: 'Plugins', icon: PluginsIcon, render: () => <PluginsSection /> },
  { id: 'downloads', label: 'Downloads', icon: DownloadIcon, render: () => <DownloadsSection /> },
  { id: 'uploads', label: 'Uploads', icon: UploadIcon, render: () => <UploadsSection /> },
  { id: 'help', label: 'Help', icon: InfoIcon, render: () => <HelpSection /> },
];

/** A section's content, every one drawn as rows (rows C), and under it the
 *  rows every section ends with (`footer`), on the same left and right edge. */
function SectionBody({ section, footer }: { section: Section; footer?: ReactNode }) {
  const width = section.wide ? 'max-w-5xl' : 'max-w-3xl';
  return (
    <div className="flex flex-col gap-section">
      <div data-settings-section-body={section.id} className={width}>
        {section.render()}
      </div>
      {footer && (
        <div data-settings-footer className={cn('flex flex-col gap-block', width)}>
          {footer}
        </div>
      )}
    </div>
  );
}

const MENU_ROW = 'flex items-center gap-row rounded-md px-row py-cluster text-sm font-medium transition-colors';
const MENU_ON = 'bg-ember/14 text-foreground';
const MENU_OFF = 'text-foreground/70 hover:bg-secondary/60 hover:text-foreground';

function MenuItem({ href, label, icon: Icon, active }: { href: string; label: string; icon: Icon; active?: boolean }) {
  return (
    <Link href={href} aria-current={active ? 'page' : undefined} className={cn(MENU_ROW, active ? MENU_ON : MENU_OFF)}>
      <Icon className={cn('size-4', active && 'text-ember')} />
      {label}
    </Link>
  );
}

/** Desktop Settings (owner pick: layout A): a slim menu styled like the app
 *  sidebar, the open section beside it under one heading. */
function MenuLayout({ sections, active, footer }: { sections: Section[]; active: Section; footer?: ReactNode }) {
  return (
    <div data-settings-layout="menu" className="flex items-start gap-section">
      <div className="w-52 shrink-0">
        <PageTitle className="mb-block px-row">Settings</PageTitle>
        <nav aria-label="Settings" className="flex flex-col gap-inset">
          {sections.map((s) => (
            <MenuItem key={s.id} href={`/settings/${s.id}`} label={s.label} icon={s.icon} active={s.id === active.id} />
          ))}
        </nav>
      </div>
      <div className="min-w-0 flex-1 pt-cluster">
        <h2 className="mb-stack text-section-title">{active.label}</h2>
        <SectionBody section={active} footer={footer} />
      </div>
    </div>
  );
}

/** Desktop Settings. /settings itself, or a section desktop does not have
 *  (/settings/library, a phone page), opens Account. */
export function DesktopSettings({ footer }: { footer?: ReactNode } = {}) {
  const path = usePathname() ?? '/settings';
  const router = useRouter();
  const segment = path.split('/')[2];
  const active = SECTIONS.find((s) => s.id === segment);
  const needsSection = !active;
  useEffect(() => {
    if (needsSection) router.replace('/settings/profile');
  }, [needsSection, router]);

  return <MenuLayout sections={SECTIONS} active={active ?? SECTIONS[0]} footer={footer} />;
}

/** Settings' frame: desktop (lg and up) gets the menu layout, phones and
 *  narrow windows keep `phone`. Until the width is known (the server's
 *  render and hydration) the phone layout is drawn but hidden from lg up, so
 *  a phone still gets it straight from the server while a desktop window
 *  never shows it for a moment before the menu layout replaces it. The
 *  wrapper stays once the width is known, so the phone layout is not
 *  mounted twice. `footer` (the build stamp) follows the same rule, or it
 *  would sit at the top of an empty page until then. `desktopFooter` is the
 *  same thing drawn as rows, inside the open section's column. */
export function SettingsFrame({
  phone,
  footer,
  desktopFooter,
}: {
  phone: ReactNode;
  footer?: ReactNode;
  desktopFooter?: ReactNode;
}) {
  const desktop = useSettingsDesktop();
  if (desktop) return <DesktopSettings footer={desktopFooter} />;
  return (
    <div data-settings-frame={desktop === null ? 'pending' : 'phone'} className={desktop === null ? 'lg:hidden' : undefined}>
      {phone}
      {footer}
    </div>
  );
}
