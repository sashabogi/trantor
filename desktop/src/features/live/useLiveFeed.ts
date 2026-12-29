import { useEffect, useMemo, useState } from 'react';
import type { HubClient } from '../../shared/api/client';
import { createLiveApi } from './api';
import { parseItems, record } from './model';
import type { RingItem } from './LiveRing';
import { useLivePreferences } from './preferences';
import { useDocumentVisible } from './useLiveWorkspace';
import { watchLiveSeen } from './seen';

export function useLiveFeed(client?: HubClient) {
  const api = useMemo(() => client ? createLiveApi(client.baseUrl) : null, [client]);
  const prefs = useLivePreferences(client), visible = useDocumentVisible();
  const [held, setHeld] = useState<{ base: string; rows: RingItem[] }>({ base: '', rows: [] });
  useEffect(() => watchLiveSeen(value => {
    if (value.base !== client?.baseUrl) return;
    setHeld(held => ({ ...held, rows: held.rows.map(item => item.project === value.project && item.id === value.id && (value.rev === undefined || item.rev === value.rev) ? { ...item, seen: true } : item) }));
  }), [client?.baseUrl]);
  useEffect(() => {
    if (!api || !client || !visible || !prefs.loaded || !prefs.supported) return;
    let alive = true, generation = 0;
    const read = async () => {
      const run = ++generation;
      try {
        const value = await api.all({ unseen: true }), items = record(value).items;
        if (!alive || generation !== run) return;
        // Older hubs omit kind from the compact rows; their other Live fields still work.
        const rows = Array.isArray(items) ? parseItems(items.map(value => ({ kind: 'job', ...record(value) }))) : [];
        setHeld({ base: client.baseUrl, rows });
      } catch { /* Keep the last confirmed rows until the hub reconnects. */ }
    };
    void read();
    const off = client.streamEvents(event => { if (event.type === 'live.updated' || event.type === 'live.settings') void read(); });
    const timer = setInterval(() => void read(), 30_000);
    return () => { alive = false; off(); clearInterval(timer); };
  }, [api, client, visible, prefs.loaded, prefs.supported]);
  return prefs.supported && held.base === client?.baseUrl ? held.rows : [];
}
