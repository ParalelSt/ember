import type { ReactNode } from 'react';

/** The "Clear all" text button at the right of the "Recent searches"
 *  heading. Presentational: the caller owns the mutation. */
export function ClearRecentsButton({ onClear }: { onClear: () => void }): ReactNode {
  return (
    <button
      type="button"
      onClick={onClear}
      className="text-sm text-muted-foreground hover:text-foreground focus-visible:text-foreground"
    >
      Clear all
    </button>
  );
}
