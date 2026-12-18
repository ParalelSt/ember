'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { Popup } from '@/components/ui/popup';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { logger } from '@/lib/logger/client';
import { NO_ANSWER_MESSAGE } from '@/lib/connectionBlip';
import { loadDeviceInfo } from '@/lib/versions/device';
import { AttachmentPicker } from '@/components/AttachmentPicker';
import { addDroppedFiles, addPastedImage } from '@/lib/dialogAttachments';
import {
  ATTACHMENT_FIELD,
  attachmentProblem,
  ATTACHMENTS_DROPPED_TOAST,
  PAYLOAD_FIELD,
} from '@/lib/attachments';

type Kind = 'feature' | 'fix';

const MAX_NAME = 80;
const MAX_MAIN = 2000;

interface Copy {
  nameLabel: string;
  namePlaceholder: string;
  mainLabel: string;
  mainPlaceholder: string;
}

const COPY: Record<Kind, Copy> = {
  feature: {
    nameLabel: 'Name',
    namePlaceholder: 'Short name, e.g. Sleep timer',
    mainLabel: 'Description (optional)',
    mainPlaceholder:
      'What should it do, and when would you use it? e.g. Stop playback after 30 minutes so I can fall asleep to music.',
  },
  fix: {
    nameLabel: 'Name',
    namePlaceholder: 'What needs fixing, e.g. Queue jumps to the top',
    mainLabel: 'Recommended approach (optional)',
    mainPlaceholder:
      "What happens now and what you'd expect instead. For UI: what you'd see, where, and how it should work.",
  },
};

interface RequestDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The tab it opens on (the intro opens it on 'fix'). */
  initialKind?: Kind;
}

export function RequestDialog({ open, onOpenChange, initialKind = 'feature' }: RequestDialogProps) {
  const [kind, setKind] = useState<Kind>(initialKind);
  useEffect(() => {
    if (open) setKind(initialKind);
  }, [open, initialKind]);
  const [name, setName] = useState('');
  const [main, setMain] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  const copy = COPY[kind];
  const canSend =
    name.trim().length > 0 && !busy && attachmentProblem(files) === null;

  const reset = () => {
    setKind(initialKind);
    setName('');
    setMain('');
    setFiles([]);
    setError(null);
  };

  const close = (o: boolean) => {
    if (!o) reset();
    onOpenChange(o);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!canSend) return;
    setBusy(true);
    setError(null);
    try {
      await loadDeviceInfo();
      const snapshot = logger.snapshot();
      const { appVersion, shell, shellVersion, shellPlatform, route, platform } = snapshot.context;
      const payload = JSON.stringify({
        kind,
        name: name.trim(),
        main: main.trim(),
        context: { appVersion, shell, shellVersion, shellPlatform, route, platform },
      });
      // Plain JSON as before without files; with files, the same JSON as a
      // `payload` part next to them (the browser sets the multipart header).
      let body: BodyInit = payload;
      if (files.length > 0) {
        const form = new FormData();
        form.append(PAYLOAD_FIELD, payload);
        for (const f of files) form.append(ATTACHMENT_FIELD, f, f.name);
        body = form;
      }
      const res = await fetch('/api/requests', {
        method: 'POST',
        headers: files.length > 0 ? undefined : { 'Content-Type': 'application/json' },
        credentials: 'include',
        body,
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({ error: res.statusText }))) as { error?: string };
        throw new Error(err.error || `Failed: ${res.status}`);
      }
      // The route always answers JSON: anything else came from something in
      // its place (a Wi-Fi sign-in page), and the request never arrived.
      const data = (await res.json().catch(() => null)) as { attachmentsDropped?: boolean } | null;
      if (!data) throw new Error(NO_ANSWER_MESSAGE);
      if (data.attachmentsDropped) toast.warning(ATTACHMENTS_DROPPED_TOAST);
      else toast.success('Thanks, request sent');
      reset();
      onOpenChange(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Popup
      open={open}
      onOpenChange={close}
      className={`sm:max-w-md ${dragging ? 'ring-2 ring-ember ring-offset-2' : ''}`}
      title="Send a request"
      description={<>New features and fixes go to the project&apos;s Discord, each to its own channel.</>}
      actionLabel="Send"
      busyLabel="Sending…"
      busy={busy}
      actionDisabled={!canSend}
      onSubmit={submit}
      onDragEnter={(e) => { e.preventDefault(); setDragging(true); }}
      onDragOver={(e) => e.preventDefault()}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }}
      onDrop={(e) => { setDragging(false); addDroppedFiles(e, (incoming) => setFiles((current) => [...current, ...incoming])); }}
      onPaste={(e) => addPastedImage(e, (incoming) => setFiles((current) => [...current, ...incoming]))}
      data-dragging={dragging || undefined}
      aria-label="Send a request"
    >
      <div className="mt-2 flex flex-col gap-4">
          <Tabs value={kind} onValueChange={(v) => setKind(v as Kind)}>
            <TabsList variant="line">
              <TabsTrigger value="feature">New feature</TabsTrigger>
              <TabsTrigger value="fix">Fix</TabsTrigger>
            </TabsList>
          </Tabs>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="request-name">{copy.nameLabel}</Label>
            <Input
              id="request-name"
              value={name}
              onChange={(e) => setName(e.target.value.slice(0, MAX_NAME))}
              placeholder={copy.namePlaceholder}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="request-main">{copy.mainLabel}</Label>
            <Textarea
              id="request-main"
              value={main}
              onChange={(e) => setMain(e.target.value.slice(0, MAX_MAIN))}
              placeholder={copy.mainPlaceholder}
              rows={4}
            />
          </div>
          <AttachmentPicker files={files} onChange={setFiles} disabled={busy} />
          {error && <p className="text-sm text-destructive">{error}</p>}
      </div>
    </Popup>
  );
}
