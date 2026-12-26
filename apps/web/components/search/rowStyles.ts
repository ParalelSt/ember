/** A desktop artist row: the same box as a song row (TrackRow's list
 *  density), so the two read as one list. The quick results' album rows
 *  share it. */
export const ARTIST_ROW =
  'grid w-full min-w-0 items-center gap-row rounded-md py-cluster transition-colors hover:bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

/** The quick results (desktop dropdown, phone sheet) have one left edge and
 *  one right edge: the box pads `cluster` (8px) and every heading, label and
 *  row pads `row` (12px), so pictures and buttons sit 20px from the border
 *  while a row's hover background still has room around its picture. */
export const QUICK_PAD = 'px-row';
