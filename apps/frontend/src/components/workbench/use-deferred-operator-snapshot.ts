'use client';

import { useEffect, useState } from 'react';
import {
  loadOperatorServerSnapshot,
  type OperatorServerSnapshot
} from '@/lib/operator-task-api';

const emptyOperatorServerSnapshot: OperatorServerSnapshot = {
  artifacts: [],
  artifactTotal: 0,
  tasks: [],
  taskTotal: 0,
  queueMetrics: null,
  nativeTaskApisAvailable: false,
  artifactLoadFailed: false,
  taskLoadFailed: false,
  queueMetricsLoadFailed: false
};

export function useDeferredOperatorSnapshot(ready: boolean) {
  const [snapshot, setSnapshot] = useState(emptyOperatorServerSnapshot);

  useEffect(() => {
    if (!ready) return;
    let active = true;
    const timer = window.setTimeout(() => {
      loadOperatorServerSnapshot()
        .then((next) => { if (active) setSnapshot(next); })
        .catch(() => undefined);
    }, 800);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [ready]);

  return snapshot;
}
