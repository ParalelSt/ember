import type { ClipboardEvent, DragEvent } from 'react';

export function addDroppedFiles(event: DragEvent, add: (files: File[]) => void) {
  event.preventDefault();
  const files = Array.from(event.dataTransfer.files);
  if (files.length) add(files);
}

export function addPastedImage(event: ClipboardEvent, add: (files: File[]) => void) {
  const files = Array.from(event.clipboardData.files).filter((file) => file.type.startsWith('image/'));
  if (files.length) {
    event.preventDefault();
    add(files);
  }
}
