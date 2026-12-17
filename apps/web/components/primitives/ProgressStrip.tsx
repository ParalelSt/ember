import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { ProgressRing } from '@/components/primitives/ProgressRing';
import { CloseIcon } from '@/components/icons';
import { cn } from '@/lib/utils';

interface StripProps {
  testId: string;
  status?: string;
  busy?: boolean;
  children: ReactNode;
}

export function ProgressStrip({ testId, status, busy, children, current, total, slowed, error, label, onStop }: StripProps & {
  current: number;
  total: number;
  slowed?: boolean;
  error?: string | null;
  label?: string;
  onStop: () => void;
}) {
  const pct = total ? (current / total) * 100 : 0;
  return (
    <div data-testid={testId} data-status={status} className="overflow-hidden rounded-lg border border-border bg-card">
      <div className="flex items-center gap-row px-block py-row">
        <ProgressRing done={current} total={total} size={18} label={label} />
        <div className="min-w-0 flex-1 text-sm">
          <span className="font-medium">{children}</span>
          <span className="text-muted-foreground max-md:hidden">
            {slowed ? ` · ${error ?? 'Waiting a moment before carrying on.'}` : ' · You can leave this page, it keeps going.'}
          </span>
        </div>
        <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={onStop} disabled={busy}>
          Stop
        </Button>
      </div>
      <div className="h-0.5 bg-muted">
        <div className={cn('h-full transition-[width] duration-300', slowed ? 'bg-muted-foreground' : 'bg-ember')} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

export function ProgressSummary({ testId, status, busy, children, title, action, onDismiss }: StripProps & {
  title: string;
  action?: ReactNode;
  onDismiss: () => void;
}) {
  return (
    <div
      data-testid={testId}
      data-status={status}
      // Stacks on phones only when there is a button to give the full width
      // (Review); a lone dismiss stays at the end of the row.
      className={cn(
        'flex items-center gap-row rounded-lg border border-border bg-card px-block py-row',
        action && 'max-md:flex-col max-md:items-stretch',
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium">{title}</div>
        {children}
      </div>
      <div className="flex items-center gap-cluster">
        {action}
        <Button variant="ghost" size="icon" aria-label="Dismiss" onClick={onDismiss} disabled={busy} className="text-muted-foreground">
          <CloseIcon className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}

export function ProgressCounts({ stats, prefix }: {
  stats: { n: number; label: string; tone: string }[];
  prefix?: string;
}) {
  return (
    <div className="mt-inset flex flex-wrap gap-x-block gap-y-inset text-sm">
      {stats.map((s) => (
        <span key={s.label} data-testid={prefix && `${prefix}-count-${s.label.replace(' ', '-')}`} className="tabular-nums">
          <span className={cn('font-semibold', s.tone)}>{s.n}</span> <span className="text-muted-foreground">{s.label}</span>
        </span>
      ))}
    </div>
  );
}
