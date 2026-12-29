import { useEffect, useState } from 'react';
import { createLiveApi } from './api';
import { LiveFiles } from './files';
import type { RingItem } from './LiveRing';

export function LiveRailPreview({ item, base }: { item: RingItem; base?: string }) {
  const entry = item.entries?.find(e => e.type === 'image');
  const [held, setHeld] = useState({ key: '', url: '' });
  const key = `${base}/${item.project}/${item.id}/${entry?.sha256}`;
  useEffect(() => {
    if (!base || !entry || entry.size > 4 * 1024 * 1024) return;
    const files = new LiveFiles(createLiveApi(base).file, 4 * 1024 * 1024);
    let alive = true;
    void files.get(item.project, item.id, entry).then(url => { if (alive) setHeld({ key, url }); }).catch(() => { /* A missing picture leaves the title and progress available. */ });
    return () => { alive = false; files.dispose(); };
  }, [base, item.project, item.id, entry, key]);
  return <span className="live-rail-preview" aria-hidden="true">{held.key === key && held.url && <img src={held.url} alt="" />}</span>;
}
