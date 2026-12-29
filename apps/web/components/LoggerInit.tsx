'use client';

import { useEffect } from 'react';
import { logger } from '@/lib/logger/client';
import { installStoreCrumbs } from '@/lib/logger/crumbs';
import { subscribeNativeLog } from '@/lib/nativeLog';
import { forwardDesktopGateEvents } from '@/lib/desktopGateEvents';
import { bootPerf } from '@/lib/perf/client';

/** Client-only mount that boots the logger. Renders nothing. Idempotent:
 *  multiple mounts share the underlying logger singleton. Route-change
 *  breadcrumbs are recorded by the logger itself (boot() wraps
 *  history.pushState / popstate) rather than from a pathname effect here,
 *  so there is exactly one source of 'route' breadcrumbs. */
export function LoggerInit() {
  useEffect(() => {
    logger.boot();
    // Downloads and the connection, read off their stores.
    installStoreCrumbs();
    // The perf log (lib/perf): this effect is the moment the page finished
    // hydrating, which is the launch record's "hydrated" mark.
    bootPerf();
    // Android only: forwards the native plugin's `nativeLog` events (download
    // and service failures) into the same buffer, and drains whatever the
    // plugin buffered before this page loaded.
    subscribeNativeLog();
    // Desktop only: the launch gate's update events, kept by the shell
    // until a page could send them.
    void forwardDesktopGateEvents();
  }, []);

  return null;
}
