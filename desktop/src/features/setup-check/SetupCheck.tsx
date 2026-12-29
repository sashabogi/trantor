import { openUrl } from '@tauri-apps/plugin-opener';
import { useEffect, useRef, useState } from 'react';
import { Bell, Bot, Check, ChevronDown, Clock, ListChecks, LoaderCircle, MessageSquare, Plug, Terminal, Wrench, ArrowLeftRight, CircleAlert, type LucideIcon } from 'lucide-react';
import { Icon } from '../../v2/ui/Icon';
import { Button } from '../../v2/ui/Button';
import { setupCheckApi, type SetupAction, type SetupCheckApi, type SetupChange, type SetupRow, type SetupSnapshot } from './api';
import { publishSetup, lastSetupSnapshot, setSetupHint, useSetupHint, neededCount } from './hint';
import { setupWords, setupGroups, ownWords, codexOnlyWords } from './words';
import './setup-check.css';

const icons = new Map<string, LucideIcon>([
  ['plugin', Plug], ['wake', Bell], ['herdr', Terminal], ['chats', Clock],
  ['handoff', ArrowLeftRight], ['codex', Bot], ['tools', Wrench], ['wakeFree', MessageSquare],
]);
const GROUPS = ['agent', 'needed', 'good', 'choice'] as const;
const countWord = (n: number) => ['', 'one', 'two', 'three'][n] ?? String(n);

export function SetupCheck({ api = setupCheckApi, settings = false, onReport }: {
  api?: SetupCheckApi;
  settings?: boolean;
  onReport?: (report: SetupSnapshot) => void;
}) {
  const [report, setReport] = useState<SetupSnapshot | null>(null);
  const [checking, setChecking] = useState(true);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);
  const [confirmUndo, setConfirmUndo] = useState<string | null>(null);
  const [running, setRunning] = useState<string | null>(null);
  const [queue, setQueue] = useState<string[]>([]);
  const [changedHere, setChangedHere] = useState<string[]>([]);
  const mounted = useRef(false);
  const stop = useRef(false);
  const busy = useRef(false);
  const firstLook = useRef(true);
  const notify = useRef(onReport);
  notify.current = onReport;
  const hint = useSetupHint(false);
  const accept = (data: SetupSnapshot) => {
    if (!mounted.current) return;
    setReport(data); publishSetup(data); notify.current?.(data);
  };
  const check = async () => {
    setChecking(true); setError('');
    try {
      const previous = firstLook.current && api === setupCheckApi ? lastSetupSnapshot() : null;
      const data = await api.check();
      if (previous?.changed.length) data.changed = [...new Map([...previous.changed, ...data.changed].map(item => [item.id, item])).values()];
      firstLook.current = false;
      accept(data);
    }
    catch (e) { if (mounted.current) setError(String(e)); }
    finally { if (mounted.current) setChecking(false); }
  };
  useEffect(() => {
    mounted.current = true;
    void check();
    return () => { mounted.current = false; stop.current = true; };
    // A different API starts a new read; changing the callback does not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  const change = async (action: SetupAction, ids: string[], value?: 'ask' | 'auto') => {
    if (busy.current || !report) return;
    busy.current = true; stop.current = false; setQueue(ids); setError('');
    let next = report;
    const problems = new Map<string, SetupChange>();
    try {
      for (const id of ids) {
        if (stop.current || !mounted.current) break;
        if (next.rows.find(row => row.id === id)?.state === 'own' && action !== 'undo') continue;
        setRunning(id);
        let result;
        try { result = await (value ? api.change(action, id, value) : api.change(action, id)); }
        catch (e) { result = { id, state: 'failed' as const, problem: { text: String(e), steps: ['Check the message below, then try again.'] } }; }
        if (result.problem) problems.set(id, result);
        next = { ...next, rows: next.rows.map(row => row.id === id ? { ...row, ...result, value: value ?? row.value, undo: result.state === 'ok' && action !== 'undo' } : row) };
        accept(next);
        if (!mounted.current) break;
        if (result.state === 'failed') setExpanded(id);
        else setChangedHere(prev => [...new Set([...prev, id])]);
        setQueue(prev => prev.filter(item => item !== id));
        try {
          next = await api.check();
          next = { ...next, rows: next.rows.map(row => {
            const problem = problems.get(row.id);
            return problem && row.state !== 'ok' ? { ...row, ...problem } : row;
          }) };
          accept(next);
        } catch (e) { if (mounted.current) setError(String(e)); }
      }
    } finally {
      busy.current = false;
      if (mounted.current) { setRunning(null); setQueue([]); }
    }
  };
  const actionable = report?.rows.filter(row => row.group === 'needed' && row.state !== 'ok' && row.state !== 'own' && row.state !== 'unknown') ?? [];
  const own = report?.rows.filter(row => row.state === 'own') ?? [];
  const pristineReady = !settings && changedHere.length === 0 && report && report.rows.some(row => row.group === 'needed') && neededCount(report) === 0;
  const noAgent = report && !report.found.claude && !report.found.codex;

  const renderRow = (row: SetupRow) => {
    const words = setupWords(row.id);
    const codexOnly = row.id === 'codex' && !report?.found.claude;
    const personal = row.state === 'own';
    const title = personal && row.id === 'chats' ? ownWords.chatsTitle.replace('{days}', String(row.value ?? ''))
      : personal && row.id === 'tools' ? ownWords.toolsTitle : codexOnly ? codexOnlyWords.title : words.title;
    const description = personal && row.id === 'chats' ? ownWords.chatsDescription
      : personal && row.id === 'tools' ? ownWords.toolsDescription : codexOnly ? codexOnlyWords.description : words.summary;
    const isOpen = expanded === row.id;
    const working = running === row.id;
    const waiting = !working && queue.includes(row.id);
    const IconType = working ? LoaderCircle : row.state === 'failed' ? CircleAlert : icons.get(row.id) ?? Bot;
    return <div key={row.id} className="setup-row" data-setup-row={row.id} data-state={row.state}>
      <div className="setup-row-main">
        <Icon icon={IconType} size={16} className={working ? 'setup-spin' : ''} />
        <div className="setup-row-copy">
          <div className="setup-row-title">{personal && row.id === 'wakeFree' && row.value === 'reject' ? ownWords.refused : title}{personal && <span className="setup-personal">{ownWords.badge}</span>}</div>
          <div className="setup-summary">{row.problem?.text ?? (personal && row.id === 'wakeFree' && row.value === 'reject' ? ownWords.refusedConsequence : description)}</div>
          {personal && !['chats', 'tools', 'wakeFree'].includes(row.id) && row.value != null && <div className="setup-summary">Set by you: <code>{JSON.stringify(row.value)}</code></div>}
          {row.group === 'choice' && words.risk && !personal && <div className="setup-summary"><strong>The risk:</strong> {words.risk}</div>}
        </div>
        <div className="setup-actions">
          {working ? <span className="setup-working">{row.id === 'herdr' ? 'Installing' : 'Working'}</span>
            : waiting ? <span className="setup-muted">Next</span>
            : personal ? null
            : row.id === 'handoff' && row.state !== 'failed' ? <div className="setup-handoff" role="group" aria-label="When a chat gets full">{(['ask', 'auto'] as const).map(value => <button key={value} type="button" aria-pressed={row.value === value} disabled={busy.current} onClick={() => void change('fix', [row.id], value)}>{value === 'ask' ? 'Ask me first' : 'By itself'}</button>)}</div>
            : row.state === 'ok' ? <><span className="setup-ok"><Icon icon={Check} size={14} /> {changedHere.includes(row.id) ? 'Done' : 'On'}</span>{row.undo && <Button size="sm" variant="quiet" disabled={busy.current} onClick={() => { if (row.id === 'herdr' || row.id === 'chats') { setExpanded(row.id); setConfirmUndo(row.id); } else void change('undo', [row.id]); }}>Undo</Button>}</>
            : row.state === 'unknown' ? <span className="setup-muted">Could not check</span>
            : <Button size="sm" disabled={busy.current || (row.id === 'trantor' && !report?.found.node)} variant={row.state === 'failed' ? 'primary' : 'secondary'} onClick={() => { if (row.id === 'node') void openUrl('https://nodejs.org').catch(e => setError(String(e))); else void change(row.group === 'choice' ? 'allow' : 'fix', [row.id]); }}>{row.state === 'failed' ? 'Try again' : row.group === 'choice' ? 'Allow' : words.action}</Button>}
          <button type="button" className="setup-expand" aria-label={`${isOpen ? 'Hide' : 'Show'} details for ${words.title}`} aria-expanded={isOpen} aria-controls={`setup-details-${row.id}`} onClick={() => setExpanded(isOpen ? null : row.id)}><Icon icon={ChevronDown} size={14} style={{ transform: isOpen ? 'rotate(180deg)' : undefined }} /></button>
        </div>
      </div>
      {isOpen && <div id={`setup-details-${row.id}`} className={`setup-details ${row.problem ? 'setup-problem' : ''}`}>
        {confirmUndo === row.id && <div className="setup-undo-confirm"><p>{words.details.find(([label]) => label === 'Undo')?.[1]}</p><Button size="sm" variant="danger" onClick={() => { setConfirmUndo(null); void change('undo', [row.id]); }}>Undo {title}</Button><Button size="sm" variant="quiet" onClick={() => setConfirmUndo(null)}>Keep it</Button></div>}
        {row.problem && row.problem.steps.length > 0 && <div role="status"><strong>What to do</strong><ol>{row.problem.steps.map((step, i) => <li key={i}>{step}</li>)}</ol>{row.id === 'wake' && row.state === 'failed' && <Button size="sm" onClick={() => void openUrl('x-apple.systempreferences:com.apple.LoginItems-Settings.extension').catch(e => setError(String(e)))}>Open Login Items</Button>}<details><summary>Show what the Mac said</summary><p>{row.problem.text}</p></details></div>}
        {!row.problem && <dl>{words.details.map(([label, text]) => <div key={label}><dt>{label}</dt><dd>{text}</dd></div>)}
          {row.files.length > 0 && <div><dt>File</dt><dd>{row.files.map(file => <code key={file}>{file}<br /></code>)}<span>{words.fileNote}</span></dd></div>}
        </dl>}
      </div>}
    </div>;
  };

  return <div className="setup-check" data-setup-check>
    {settings && <div className="setup-page-heading"><div><h2>Your setup</h2><p>What Trantor needs from Claude Code and Codex.{report && <> Last checked {new Date(report.checkedAt).toLocaleString()}.</>}</p></div><Button size="sm" disabled={checking || busy.current} onClick={() => void check()}>Check again</Button></div>}
    {checking && !report && <div role="status"><div className="setup-looking"><Icon icon={LoaderCircle} size={16} className="setup-spin" /><div><strong>Looking at your setup</strong><p>Trantor only reads. Nothing changes until you click.</p></div></div><div className="setup-group-box">{['Claude Code', 'Codex', 'Your Claude settings', 'Your Codex settings', 'What runs in the background for Trantor'].map(title => <div className="setup-loading-row" key={title}><span>{title}</span><span>reading</span></div>)}</div></div>}
    {error && <div role="alert" className="setup-error"><p>{error}</p>{!settings && <Button size="sm" onClick={() => void check()}>Check again</Button>}</div>}
    {report && <>
      {!settings && Object.values(report.found).some(Boolean) && !pristineReady && <div className="setup-found"><span>Found on this Mac</span>{Object.entries(report.found).filter(([, version]) => version).map(([id, version]) => <span key={id}><Icon icon={Check} size={14} />{id === 'claude' ? 'Claude Code' : id === 'codex' ? 'Codex' : id === 'node' ? 'Node' : id === 'trantor' ? 'Trantor' : id} {version}</span>)}</div>}
      {!noAgent && neededCount(report) === 0 && <div className="setup-ready"><Icon icon={Check} size={20} /><div><strong>Everything Trantor needs is there</strong><p>Nothing is missing.</p></div></div>}
      {settings && report.changed.length > 0 && <section><h3>Changed since last time</h3><div className="setup-group-box">{report.changed.map((item, i) => {
        const row = report.rows.find(row => row.id === item.id);
        return <div className="setup-change" key={`${item.id}-${i}`}><div><strong>{setupWords(item.id).title}</strong><p>{JSON.stringify(item.from ?? 'not set')} → {JSON.stringify(item.to ?? 'not set')}. {item.by === 'you' ? 'You changed this yourself. Your choice, we leave it.' : item.by === 'update' ? 'Changed by an update.' : 'Changed since the last check.'}</p></div>{row && row.group === 'needed' && (row.state === 'missing' || row.state === 'failed') && <Button size="sm" variant="primary" disabled={busy.current} onClick={() => void change('fix', [row.id])}>Switch it on</Button>}</div>;
      })}</div></section>}
      {!settings && own.length > 0 && <section><h3>{ownWords.title}</h3><p>{ownWords.description}</p><div className="setup-group-box">{own.map(renderRow)}</div></section>}
      {GROUPS.map(group => {
        const {title, description} = setupGroups[group];
        const rows = report.rows.filter(row => row.group === group && (settings || row.state !== 'own') && !(pristineReady && row.state === 'ok' && row.id !== 'handoff'));
        if (!rows.length) return null;
        const summary = group === 'choice' && rows.length === 1
          ? description.replace('These give', 'This gives').replace('Both are', 'It is')
          : description;
        return <section key={group}><div className="setup-group-heading"><div><h3>{noAgent && group === 'needed' ? 'Needed for every agent' : title}</h3><p>{noAgent && group === 'needed' ? 'In this order. Trantor looks again after each one.' : group === 'needed' && !report.found.claude && report.found.codex ? codexOnlyWords.needed : group === 'needed' ? summary.replace('three', countWord(rows.length)) : group === 'choice' && rows.some(row => row.state === 'ok') ? summary.replace(/(?:Both are|It is) off, and /, '') : summary}</p></div>{group === 'needed' && !noAgent && (queue.length > 0 ? <Button size="sm" onClick={() => { stop.current = true; setQueue(current => current.filter(id => id === running)); }}>Stop</Button> : actionable.length > 0 && <Button size="sm" variant="primary" disabled={busy.current} onClick={() => void change('fix', actionable.map(row => row.id))}>{actionable.length === 1 ? 'Add this one' : `Add these ${countWord(actionable.length)}`}</Button>)}</div><div className="setup-group-box">{rows.map(renderRow)}</div></section>;
      })}
      {!settings && !pristineReady && <div className="setup-footnote">{noAgent ? <><strong>You can skip this and look around.</strong> No agent can work until one is installed.</> : <><strong>You can skip all of this.</strong> The board, cards and settings work anyway. Without the needed things, chats may not open in Trantor, agents may not know their role, and resting agents may not wake. You find this list again in Settings, Your setup.</>}</div>}
      {!report.found.claude && report.found.codex && <div className="setup-footnote">{codexOnlyWords.note}</div>}
      {settings && <div className="setup-hint-setting"><div><strong>Tell me when something needed goes missing</strong><p>A quiet line at the bottom of the window. Never a pop-up.</p></div><button type="button" role="switch" aria-checked={hint.enabled} aria-label="Tell me when something needed goes missing" onClick={() => setSetupHint(!hint.enabled)}><span className="setup-switch" data-on={hint.enabled} />{hint.enabled ? 'On' : 'Off'}</button></div>}
    </>}
  </div>;
}

export function SetupHint({ onOpen }: { onOpen: () => void }) {
  const { count } = useSetupHint();
  return count > 0 ? <button type="button" className="setup-quiet-hint" onClick={onOpen}><Icon icon={ListChecks} size={12} />{count} {count === 1 ? 'thing' : 'things'} missing in your setup</button> : null;
}
