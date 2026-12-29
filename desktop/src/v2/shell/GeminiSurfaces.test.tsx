// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { mockIPC, clearMocks } from '@tauri-apps/api/mocks';
import { PlansBar } from './BottomBar';
import { visibleBalanceRows, type PlansReport } from './useBalances';
import { chipFrom, isZombie, type BalanceRow } from '../../features/fleet/balanceChips';
import { brandFor } from '../../features/fleet/brands';
import { vendorOf, toSeatViews } from '../screens/Agents/model';
import { vendorOf as usageVendor, VENDORS } from '../screens/Usage/model';
import { planCards } from '../screens/Usage/plans';
import { availableAgent, agentDisabledReason } from '../../features/workspace/crewControlApi';
import type { AgentStatus } from '../../features/settings/agents/agentSettings';
import { SeatStrip } from '../screens/Workspace/SeatStrip';
import { seatViews } from '../screens/Workspace/seatModel';
import { paneTargets } from '../../features/workspace/paneTargets';
import type { Crew } from '../screens/Workspace/useCrew';
import { switchChoices, modelsForAgent } from '../../features/chat/switch/choices';
import { DEFAULT_SWITCH_SETTINGS } from '../../features/chat/switch/state';

// SAFETY: React's optional test flag is not part of the DOM typings.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const agent: AgentStatus = { id: 'gemini', label: 'Gemini', cli: 'agy', launch: 'gemini', installed: true, enabled: true, isDefault: false, homepage: '', install: '' };
const crew: Crew = { available: [agent], busy: false, notice: null, start: vi.fn(), stop: vi.fn(), swap: vi.fn(), stopHelper: vi.fn(), dismiss: vi.fn() };
let host: HTMLDivElement, root: Root;
beforeEach(() => { mockIPC(() => null); host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); vi.restoreAllMocks(); });
const usage = (): BalanceRow => ({ provider: 'agy', label: 'Gemini (Antigravity)', kind: 'windows', ok: true, low: true,
  windows: [{ name: '5h', usedPct: 95, resetsAt: Date.now() + 3600000 }, { name: '7d', usedPct: 40, resetsAt: Date.now() + 86400000 }] });
const report = (entries: BalanceRow[]): PlansReport => ({ ts: Date.now(), lowCount: 1, stale: false, entries });

it('bottom bar and popover show Gemini mark, both windows, low colour, resets and common refresh', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(new Date('2026-12-29T05:48:00Z').getTime());
  const refresh = vi.fn();
  const rowUsage = usage();
  rowUsage.windows = [{ name: '5h', usedPct: 95, resetsAt: Date.now() + 3540000 }, { name: '7d', usedPct: 40, resetsAt: Date.now() + 86340000 }];
  await act(async () => root.render(<PlansBar report={report([rowUsage, { ...rowUsage, provider: 'codex', label: 'Codex' }])} failure={null} refreshError={null} machines={null} spinning={false} onRefresh={refresh} onOpenUsage={vi.fn()} />));
  const chip = host.querySelector('[data-chip="agy"]');
  expect(chip?.querySelector('[data-brand="Gemini"] svg')).not.toBeNull();
  expect(chip?.textContent).toContain('95% 59m · 40% 23h 59m');
  expect(chip?.textContent?.trim()).toBe(host.querySelector('[data-chip="codex"]')?.textContent?.trim());
  expect(chip?.textContent).not.toContain('resets in');
  expect(chip?.getAttribute('title')).not.toContain('Antigravity');
  expect(chip?.querySelector('[data-bar-meter] span')?.getAttribute('style')).toContain('--v2-warn');
  await act(async () => host.querySelector<HTMLButtonElement>('[data-bar-chips]')?.click());
  const row = host.querySelector('[data-usage-row="agy"]');
  expect(row?.textContent).toContain('Gemini');
  expect(row?.textContent).not.toContain('Antigravity');
  await act(async () => row?.querySelector('button')?.click());
  expect(row?.textContent).toContain('95% used');
  expect(row?.textContent).toContain('40% used');
  expect(row?.textContent).toContain('Session (5h)');
  expect(row?.textContent).toContain('Weekly, all models');
  const button = host.querySelector<HTMLButtonElement>('[aria-label="Refresh plans and balances"]');
  await act(async () => button?.click());
  expect(refresh).toHaveBeenCalledOnce();
});

it('only unknown Gemini windows keep the explicit usage and reset wording', () => {
  const now = Date.now();
  const row = usage();
  row.windows = [{ name: '5h', usedPct: 35, resetsAt: now + 3540000 }, { name: '7d', usedPct: 40 }];
  expect(chipFrom(row, { now })?.value).toBe('35% used 59m · 7d 40% used · reset unknown');
  row.windows = [{ name: '5h', usedPct: null, resetsAt: now + 3540000 }, { name: '7d', usedPct: 40, resetsAt: now + 86340000 }];
  expect(chipFrom(row, { now })?.value).toBe('5h usage unknown · resets in 59m · 40% used 23h 59m');
});

it('agy remains visible, retired gemini rows remain hidden, no installed row means no new chip', () => {
  const old: BalanceRow = { provider: 'gemini', kind: 'subscription', ok: true, low: false };
  expect(visibleBalanceRows(report([old, usage()])).map(r => r.provider)).toEqual(['agy']);
  expect(visibleBalanceRows(report([old]))).toEqual([]);
  expect(visibleBalanceRows(report([]))).toEqual([]);
  expect(isZombie({ ...usage(), kind: 'subscription' }, Date.now() - 48 * 3600000)).toBe(false);
  expect(visibleBalanceRows(report([{ ...usage(), ok: false, reason: 'not_installed' }]))).toEqual([]);
  expect(chipFrom({ ...usage(), ok: false, reason: 'not_logged_in' })?.value).toBe('Sign in');
});

it('unknown Gemini usage stays unknown in chips, usage cards and popover details', async () => {
  const row = usage(); row.windows = [{ name: '5h', usedPct: null }, { name: '7d', usedPct: null }];
  expect(chipFrom(row)?.barPct).toBeNull();
  expect(planCards([row], Date.now(), Date.now())[0].headline).toBe('quota unknown');
  await act(async () => root.render(<PlansBar report={report([row])} failure={null} refreshError={null} machines={null} spinning={false} onRefresh={vi.fn()} onOpenUsage={vi.fn()} />));
  await act(async () => host.querySelector<HTMLButtonElement>('[data-bar-chips]')?.click());
  await act(async () => host.querySelector<HTMLButtonElement>('[data-usage-row="agy"] button')?.click());
  expect(host.querySelector('[data-usage-detail="agy"]')?.textContent).toContain('usage unknown');
  expect(host.textContent).not.toContain('0%');
});

it('seat gemini and provider agy share one identity and one seat tab', async () => {
  const peer = { session: 'gemini:demo', llm: 'gemini', kind: 'agent', lastSeen: Date.now(), status: 'idle', online: true };
  expect(vendorOf(peer)).toBe('Gemini');
  expect(toSeatViews([peer], new Set())).toHaveLength(1);
  expect(brandFor('agy')?.svg).toBe(brandFor(peer.session)?.svg);
  expect(chipFrom(usage())?.label).toBe(vendorOf(peer));
  expect(usageVendor('gemini:demo')).toBe('Gemini');
  expect(VENDORS).toContain('Gemini');
  const seats = seatViews(paneTargets([peer], null, undefined, 'demo'), []);
  await act(async () => root.render(<SeatStrip project="demo" seats={seats} selectedKey={peer.session} onSelect={vi.fn()} layout="focus" onLayout={vi.fn()} crew={crew} cards={[]} mayDo={null} needs={{}} />));
  expect(host.querySelectorAll('[role="tablist"][aria-label="Seats"] [role="tab"]')).toHaveLength(1);
  expect(host.querySelector('[role="tab"] svg path')).not.toBeNull();
  expect(host.querySelector('[role="tab"]')?.getAttribute('aria-label')).toMatch(/^gemini,/);
  expect(host.querySelector('[data-tab-badge]')?.textContent).toBe('gemini');
});

it('crew choices match gemini to agy quota and preserve installation and sign-in states', () => {
  expect(availableAgent(agent, [{ provider: 'agy', ok: true, windows: [{ usedPct: 100 }] }])).toBe(false);
  expect(agentDisabledReason(agent, [{ provider: 'agy', ok: false, error: 'Sign in with agy login' }])).toContain('Sign in');
  expect(agentDisabledReason({ ...agent, installed: false }, [])).toContain('not installed');
  expect(agentDisabledReason(agent, [])).toContain('quota unknown');
});

it('chat picker lists Gemini with its agy quota but keeps unsupported orchestrator switching disabled', () => {
  const now = Date.now();
  const choices = switchChoices({ agents: [agent], providers: [], machines: ['linuxbox'], checkedAt: now, error: '',
    capacity: { ts: now, budgets: { providers: [{ provider: 'agy', ok: true, machine: 'linuxbox', ageMs: 0,
      windows: [{ name: '5h', usedPct: 35 }, { name: '7d', usedPct: 40 }] }] } } }, DEFAULT_SWITCH_SETTINGS, now);
  expect(choices).toHaveLength(1);
  expect(choices[0].label).toBe('Gemini');
  expect(choices[0].description).toContain('5h 65% left');
  expect(choices[0].disabledReason).toContain('no orchestrator launch adapter');
  expect(modelsForAgent(agent)).toEqual([{ value: '', label: 'Agent default' }]);
});
