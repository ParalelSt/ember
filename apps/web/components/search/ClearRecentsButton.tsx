'use client';

import { useState, type ReactNode } from 'react';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';

/** The "Clear all" text button at the right of the "Recent searches"
 *  heading. Asks first; the caller owns the mutation. */
export function ClearRecentsButton({ onClear }: { onClear: () => void }): ReactNode {
  const [confirming, setConfirming] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => setConfirming(true)}
        className="text-sm text-muted-foreground hover:text-foreground focus-visible:text-foreground"
      >
        Clear all
      </button>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Clear recent searches?"
        description="This removes every song from your recent searches."
        confirmLabel="Clear"
        variant="destructive"
        onConfirm={onClear}
      />
    </>
  );
}
