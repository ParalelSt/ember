'use client';

import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { CheckIcon } from '@/components/icons';
import { cn } from '@/lib/utils';

type StatusPillProps = {
  testId: string;
  title: string;
  overBar?: boolean;
  className?: string;
} & ({
  state: 'running' | 'paused';
  leading: ReactNode;
  detail: string;
  expanded: boolean;
  onToggle: () => void;
  action?: { label: string; onClick: () => void; disabled?: boolean };
} | {
  state: 'done' | 'check';
  onClick: () => void;
  /** Defaults to a check mark. */
  icon?: ReactNode;
  trailing?: ReactNode;
});

export function StatusPill(props: StatusPillProps) {
  const { testId, title, overBar } = props;
  const pillAt = cn(
    'absolute left-1/2 z-40 flex max-w-[calc(100%-1.5rem)] -translate-x-1/2 items-center gap-inset whitespace-nowrap rounded-full border border-border bg-popover/95 shadow-2xl backdrop-blur',
    overBar ? 'bottom-24' : 'bottom-row md:bottom-block',
    props.className,
  );

  if ('onClick' in props) {
    return (
      <button
        type="button"
        data-testid={`${testId}-chip-status`}
        data-state={props.state}
        onClick={props.onClick}
        className={cn(pillAt, 'py-inset pl-inset pr-row text-[13px] font-semibold')}
      >
        <span className="grid size-7 shrink-0 place-items-center rounded-full bg-ember/15 text-ember">
          {props.icon ?? <CheckIcon className="h-3.5 w-3.5" />}
        </span>
        {title}
        {props.trailing}
      </button>
    );
  }

  const { expanded, action } = props;
  return (
    <div data-testid={`${testId}-pill`} className={cn(pillAt, 'p-inset pr-cluster')}>
      <button
        type="button"
        data-testid={`${testId}-chip-status`}
        data-state={props.state}
        aria-expanded={expanded}
        onClick={props.onToggle}
        className="flex min-w-0 items-center gap-row rounded-full pr-cluster text-left"
      >
        {props.leading}
        <span className="min-w-0">
          <b className="block text-[13px]">{title}</b>
          <small data-testid={`${testId}-pill-detail`} className="block truncate text-[11.5px] text-muted-foreground">
            {props.detail}
          </small>
        </span>
      </button>
      {expanded && action && (
        <Button type="button" size="sm" variant="outline" className="rounded-full"
          disabled={action.disabled} onClick={action.onClick}>
          {action.label}
        </Button>
      )}
    </div>
  );
}
