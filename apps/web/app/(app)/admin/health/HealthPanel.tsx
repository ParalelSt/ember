'use client';

import { useState } from 'react';
import { SectionHeader } from '@/components/page/SectionHeader';
import { EmptyState } from '@/components/page/EmptyState';
import { Button } from '@/components/ui/button';
import { useServerHealth } from '@/hooks/useAdmin';
import type { HealthRange, PublicHealthSample } from '@/lib/health/publicPayload';

const RANGES: HealthRange[] = ['1h', '6h', '24h', '7d'];
const labels: Record<string, string> = { next: 'Ember web server', pocketbase: 'PocketBase', python: 'Music helper (Python / yt-dlp)', music: 'Music cache', pb_data: 'Database', logs: 'Logs', next_build: 'Builds', node_modules: 'node_modules', backups: 'Backups' };
const gb = (n: number | null | undefined) => n === null || n === undefined ? 'Unavailable on this system' : `${(n / 1024 ** 3).toFixed(2)} GB`;
const mb = (n: number | null | undefined) => n === null || n === undefined ? 'Unavailable on this system' : `${(n / 1024 ** 2).toFixed(0)} MB`;
function Card({ title, children }: { title: string; children: React.ReactNode }) { return <article className="min-w-0 rounded-lg bg-card p-row"><h3 className="font-semibold">{title}</h3><div className="mt-inset text-sm text-muted-foreground">{children}</div></article>; }
function Metric({ name, value, detail }: { name: string; value: string; detail?: string }) { return <div className="flex flex-wrap justify-between gap-x-cluster gap-y-inset border-b border-border/50 py-inset last:border-0"><span>{name}</span><span className="text-right text-foreground">{value}{detail && <small className="block text-muted-foreground">{detail}</small>}</span></div>; }
function Spark({ title, values, color }: { title: string; values: number[]; color: string }) {
  const max = Math.max(1, ...values), points = values.map((v, i) => `${values.length < 2 ? 0 : i / (values.length - 1) * 100},${36 - v / max * 32}`).join(' ');
  return <Card title={title}>{values.length < 2 ? 'Not enough history yet' : <svg viewBox="0 0 100 40" role="img" aria-label={`${title} history`} className="h-24 w-full"><polyline points={points} fill="none" stroke={color} strokeWidth="2" vectorEffect="non-scaling-stroke" /></svg>}</Card>;
}

export default function HealthPanel() {
  const [range, setRange] = useState<HealthRange>('24h');
  const [serviceFilter, setServiceFilter] = useState('all');
  const [kindFilter, setKindFilter] = useState('all');
  const { data, isLoading, error } = useServerHealth(range, serviceFilter, kindFilter);
  const sample = data?.current;
  const byRole = (role: string) => sample?.processes.filter(p => p.role === role) ?? [];
  const processStatus = (role: string) => byRole(role).length ? 'Up' : sample?.platform === 'linux' ? 'Down' : 'Unavailable on this system';
  const statusClass = (role: string) => byRole(role).length ? 'text-ember' : sample?.platform === 'linux' ? 'text-destructive' : 'text-muted-foreground';
  const folders = sample?.folders ?? [];
  const displayFolder = (key: string) => key === 'next' ? 'next_build' : key;
  return <section className="flex flex-col gap-section">
    <header><SectionHeader title="Server health" className="mb-cluster" /><p className="text-sm text-muted-foreground">Live resource status and recent history. Refreshes every 30 seconds while this page is open.</p></header>
    <div className="flex flex-wrap gap-inset" role="group" aria-label="History range">{RANGES.map(r => <Button key={r} size="sm" variant={range === r ? 'secondary' : 'ghost'} aria-pressed={range === r} onClick={() => setRange(r)}>{r}</Button>)}</div>
    {isLoading && <EmptyState>Loading server health…</EmptyState>}{error && <EmptyState>Could not load server health: {(error as Error).message}</EmptyState>}
    {data && <>
      <section className="flex flex-col gap-cluster"><SectionHeader title="Service status" /><div className="grid grid-cols-1 gap-inset sm:grid-cols-3">
        {(['next', 'pocketbase', 'python'] as const).map((role, i) => { const process = byRole(role)[0]; return <Card key={role} title={['Ember web server', 'PocketBase', 'Music helper (Python / yt-dlp)'][i]}><p className={`font-semibold ${statusClass(role)}`}>{processStatus(role)}</p><Metric name="Uptime" value={process?.uptimeSeconds == null ? 'Unavailable on this system' : `${Math.floor(process.uptimeSeconds / 3600)}h ${Math.floor(process.uptimeSeconds / 60) % 60}m`} /><Metric name="Last restart" value="Unavailable on this system" /></Card>; })}
      </div></section>
      <section className="flex flex-col gap-cluster"><SectionHeader title="Used vs allocated" /><div className="grid grid-cols-1 gap-inset sm:grid-cols-2 lg:grid-cols-3">
        <Card title="RAM"><Metric name="Ember total RSS" value={sample?.processes.length ? mb(sample.processes.reduce((a,p) => a + (p.rssBytes ?? 0), 0)) : 'Unavailable on this system'} /><Metric name="Per process" value={sample?.processes.length ? (['next', 'pocketbase', 'python'] as const).flatMap(role => byRole(role).map(p => `${role === 'next' ? 'Ember' : role} ${mb(p.rssBytes)}`)).join(', ') : 'Unavailable on this system'} /><Metric name="Allocation" value={sample?.cgroup.memoryLimitBytes ? mb(sample.cgroup.memoryLimitBytes) : sample?.cgroup.allocation ?? 'Unavailable on this system'} /><Metric name="Machine" value={sample?.host.memoryTotalBytes ? `${gb(sample.host.memoryTotalBytes)} total, ${gb(sample.host.memoryAvailableBytes)} free` : 'Unavailable on this system'} /></Card>
        <Card title="CPU"><Metric name="Per process" value={sample?.processes.some(p => p.cpuPercent !== null) ? sample.processes.map(p => `${p.role} ${p.cpuPercent?.toFixed(1) ?? 'n/a'}%`).join(', ') : 'Unavailable on this system'} /><Metric name="Allocation" value={sample?.cgroup.cpuQuota ?? 'No app-specific quota detected'} /><Metric name="Sample interval" value={sample?.processes.find(p => p.cpuIntervalMs)?.cpuIntervalMs ? `${sample.processes.find(p => p.cpuIntervalMs)!.cpuIntervalMs} ms` : 'Unavailable on this system'} /></Card>
        <Card title="Node heap"><Metric name="Used / heap limit" value={`${mb(sample?.node.heapUsedBytes)} / ${mb(sample?.node.heapLimitBytes)}`} /></Card>
        <Card title="Machine load"><Metric name="1 / 5 / 15 min" value={sample?.host.load?.map(n => n.toFixed(2)).join(' / ') ?? 'Unavailable on this system'} /></Card>
        <Card title="Swap"><Metric name="Used / total" value={sample?.host.swapTotalBytes == null ? 'Unavailable on this system' : `${gb((sample.host.swapTotalBytes ?? 0) - (sample.host.swapFreeBytes ?? 0))} / ${gb(sample.host.swapTotalBytes)}`} /></Card>
      </div></section>
      <section className="flex flex-col gap-cluster"><SectionHeader title="Storage" /><Card title="Folders and disk"><div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-cluster text-xs font-medium"><span>Folder</span><span>Size · growth · estimate</span></div>{folders.map(f => <Metric key={f.key} name={labels[displayFolder(f.key)] ?? f.key} value={f.sizeBytes == null ? 'Unavailable on this system' : `${gb(f.sizeBytes)} · ${f.growthBytesPerDay == null ? 'not enough history yet' : `${gb(f.growthBytesPerDay)}/day`} · ${f.daysUntilFull == null ? 'not enough history yet' : `${f.daysUntilFull.toFixed(0)} days until full`}`} />)}<Metric name="Disk free / total" value={folders[0]?.volumeFreeBytes == null ? 'Unavailable on this system' : `${gb(folders[0].volumeFreeBytes)} / ${gb(folders[0].volumeTotalBytes)}`} /></Card></section>
      <section className="flex flex-col gap-cluster"><SectionHeader title="History" /><div className="grid grid-cols-1 gap-inset sm:grid-cols-2"><Spark title="RSS · Ember process" values={data.history.slice(-100).map(h => h.values['process.next.rssBytes']?.avg).filter((v): v is number => v !== undefined)} color="currentColor" /><Spark title="CPU · Ember process" values={data.history.slice(-100).map(h => h.values['process.next.cpuPercent']?.avg).filter((v): v is number => v !== undefined)} color="currentColor" /></div></section>
      <section className="flex flex-col gap-cluster"><SectionHeader title="Health checks" /><Card title="Current checks"><Metric name="Event-loop lag p99" value={sample?.eventLoopDelayP99Ms == null ? 'Unavailable on this system' : `${sample.eventLoopDelayP99Ms.toFixed(1)} ms`} /><Metric name="Request error rate" value="Unavailable on this system" /><Metric name="PocketBase reachable" value={processStatus('pocketbase')} /><Metric name="yt-dlp version and age" value="Unavailable on this system" /><Metric name="Platform host metrics" value={sample?.platform === 'linux' ? 'Available on Linux' : `Unavailable on this system (${sample?.platform ?? 'unknown'})`} /></Card></section>
      <section className="flex flex-col gap-cluster"><SectionHeader title="Crashes" /><Card title="Crash history">
        <div className="mb-cluster flex flex-wrap gap-inset">
          <label className="flex items-center gap-inset">Service <select aria-label="Filter crashes by service" className="rounded bg-background px-inset py-cluster text-foreground" value={serviceFilter} onChange={e => setServiceFilter(e.target.value)}><option value="all">All</option><option value="next">Next</option><option value="pocketbase">PocketBase</option><option value="update">Update</option></select></label>
          <label className="flex items-center gap-inset">Kind <select aria-label="Filter crashes by kind" className="rounded bg-background px-inset py-cluster text-foreground" value={kindFilter} onChange={e => setKindFilter(e.target.value)}><option value="all">All</option><option value="process_exit">Process exit</option><option value="failed_update">Failed update</option><option value="give_up">Gave up</option><option value="recovery">Recovery</option></select></label>
        </div>
        {!data.crashes.length ? <p>No crash records found.</p> : <ol className="flex flex-col gap-inset">{data.crashes.map(crash => <li key={crash.id} className="rounded-md border border-border/60 p-inset">
          <div className="flex flex-wrap justify-between gap-inset"><strong>{crash.service} · {crash.kind.replaceAll('_', ' ')}</strong><time dateTime={crash.occurredAt}>{new Date(crash.occurredAt).toLocaleString()}</time></div>
          <p className="mt-cluster break-words text-foreground">{crash.message}</p>
          <p className="mt-cluster text-xs">Status: {crash.status} · Incident repeats: {crash.repeatCount}{crash.recovered === true ? ' · Recovered' : crash.recovered === false ? ' · Unrecovered' : ''}{crash.confidence === 'confirmed_oom' ? ' · cgroup OOM confirmed' : ''}</p>
          <details className="mt-inset"><summary className="cursor-pointer">Incident details and recent log lines</summary><p className="mt-cluster text-xs">Incident {crash.incidentId} · Started {new Date(crash.startedAt).toLocaleString()}{crash.endedAt ? ` · Ended ${new Date(crash.endedAt).toLocaleString()}` : ''}</p><pre className="mt-cluster max-h-72 overflow-auto whitespace-pre-wrap break-words rounded bg-background p-inset text-xs">{crash.lastLogLines.join('\n') || 'No log tail captured.'}</pre></details>
        </li>)}</ol>}
      </Card></section>
      <p className="text-xs text-muted-foreground">Last sample: {sample?.sampledAt ?? 'Unavailable on this system'}{data.historyTruncated ? ' · Older history is not shown.' : ''}</p>
    </>}
  </section>;
}
