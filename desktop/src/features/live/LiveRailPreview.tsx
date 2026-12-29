import { useEffect, useState } from 'react';
import { Box, Film, Globe, TrendingUp, Volume2 } from 'lucide-react';
import { Icon } from '../../v2/ui/Icon';
import { createLiveApi } from './api';
import { LiveFiles } from './files';
import { filmUrl, keepThumb, stillOf, thumbOf } from './filmThumbs';
import { PREVIEW_FILM } from './LiveAsset';
import { displayEntries, posterOf } from './model';
import type { RingItem } from './LiveRing';

export const iconOf = (item: RingItem) => item.kind === 'model' ? Box : item.kind === 'media' ? Film : item.kind === 'page' ? Globe : TrendingUp;
const LIMIT = 4 * 1024 * 1024;
type Shown = { key: string; url: string; film?: boolean; sound?: boolean };
/** A picture, else a film's poster or first frame, else the icon of its kind. */
export function LiveRailPreview({ item, base }: { item: RingItem; base?: string }) {
  const picture = item.entries?.find(e => e.type === 'image' && e.size <= LIMIT);
  const [held, setHeld] = useState<Shown>({ key: '', url: '' });
  const { project, id } = item, running = item.state === 'running';
  // Each step of a running item is a new revision; its film isn't fetched again for that.
  const key = `${base}/${project}/${id}/${picture?.sha256 ?? (running ? 'running' : item.rev)}`;
  useEffect(() => {
    if (!base) return;
    const api = createLiveApi(base), files = new LiveFiles(api.file, LIMIT);
    let alive = true, drop = () => {};
    const show = (shown: Omit<Shown, 'key'>) => { if (alive) setHeld({ key, ...shown }); };
    const load = async () => {
      if (picture) return show({ url: await files.get(project, id, picture) });
      const known = thumbOf(key);
      if (known) return show({ url: known });
      // The compact list names pictures only; the item itself knows its films.
      const full = await api.item(project, id), entry = full && displayEntries(full).slice(-1)[0];
      if (!alive || !full || !entry) return;
      const poster = posterOf(full, entry);
      if (poster && poster.size <= LIMIT) return show({ url: await files.get(project, id, poster) });
      if (entry.type === 'sound') return show({ url: '', sound: true });
      if (entry.type !== 'film' || entry.size > PREVIEW_FILM) return;
      const film = filmUrl(api, project, id, entry, () => alive);
      drop = film.dispose;
      show({ url: await film.url, film: true });
    };
    void load().catch(() => { /* A missing picture leaves the icon, the title and the state. */ });
    return () => { alive = false; files.dispose(); drop(); };
  }, [base, project, id, picture, key]);
  const shown = held.key === key ? held : { key, url: '' };
  return <span className="live-rail-preview" aria-hidden="true">{!shown.url ? <Icon icon={shown.sound ? Volume2 : iconOf(item)} size={20} />
    : shown.film ? <video src={`${shown.url}#t=0.1`} muted playsInline preload="auto" onSeeked={event => { const still = stillOf(event.currentTarget); if (still && !running) keepThumb(key, still); }} />
      : <img src={shown.url} alt="" />}</span>;
}
