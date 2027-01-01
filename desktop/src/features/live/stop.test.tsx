// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createLiveApi } from './api';
import { LivePanel } from './LivePanel';
import { parseItems } from './model';

const item = (extra = {}) => parseItems([{ id: 'film', project: 'asher', title: 'Film: the fire that led the way', kind: 'job', state: 'running', step: 'Rendering', progress: .4, rev: 1, startedAt: 1, updatedAt: 2, ...extra }])[0];
const api = createLiveApi('http://hub.test', async () => ({ status: 200, body: '{"ok":true}' }));
const draft = vi.fn(async () => {});
let host: HTMLDivElement, root: Root, send: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>;
const button = (name: string) => [...host.querySelectorAll('button')].find(b => b.textContent!.trim() === name);
const press = (name: string, detail = 1) => act(async () => { button(name)!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail })); });
const show = (extra = {}) => act(async () => root.render(<LivePanel items={[item(extra)]} api={api} area={{ open: true, view: 'live', placement: 'side', width: 420, seen: [], dismissed: [] }} change={() => {}} close={() => {}} actions={{ send, draft }} />));
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  draft.mockClear(); send = vi.fn(async () => {});
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await show();
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it('asks in place first, with the focus on "Keep going", and sends only after the yes', async () => {
  await press('Stop it');
  expect(send).not.toHaveBeenCalled();
  expect(button('Stop it')).toBeUndefined();
  expect(host.querySelector('.live-ask')?.textContent).toContain('Ask asher to stop this?');
  expect(document.activeElement).toBe(button('Keep going'));
  await press('Yes, stop it');
  expect(send.mock.calls).toEqual([['Please stop: Film: the fire that led the way']]);
  expect(button('Stop it')).toBeDefined();
});
it('a double click sends nothing, whichever button is under its second click', async () => {
  await press('Stop it'); await press('Yes, stop it', 2);
  expect(send).not.toHaveBeenCalled();
  // #19542 drawing A: the free "Say what to change" draft button is replaced by the composed
  // answer, so the second click of a double click lands on the dialog's own button.
  await press('Keep going', 2); await press('Yes, stop it', 2);
  expect(draft).not.toHaveBeenCalled();
  expect(button('Yes, stop it')).toBeDefined();
});
it('"Keep going", Escape and a click elsewhere all keep it going; Escape reaches nothing behind the question', async () => {
  const behind = vi.fn(); host.addEventListener('keydown', behind);
  await press('Stop it'); await press('Keep going');
  expect(document.activeElement).toBe(button('Stop it'));
  await press('Stop it');
  await act(async () => { button('Keep going')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
  expect(document.activeElement).toBe(button('Stop it')); expect(behind).not.toHaveBeenCalled();
  await press('Stop it');
  await act(async () => { host.querySelector('.live-ask span')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, detail: 1 })); });
  expect(button('Yes, stop it')).toBeDefined();
  await act(async () => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, detail: 1 })); });
  expect(button('Stop it')).toBeDefined(); expect(send).not.toHaveBeenCalled();
});
it('news keeps the question open, the end of the work takes it away, and a message that did not go out is said', async () => {
  await press('Stop it'); await show({ rev: 2, progress: .5 });
  expect(button('Yes, stop it')).toBeDefined();
  send.mockRejectedValueOnce(new Error("Open the project's chat to send this message."));
  await press('Yes, stop it');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Open the project's chat");
  await press('Stop it'); await show({ state: 'done', endedAt: 3, rev: 3 });
  expect(button('Yes, stop it')).toBeUndefined(); expect(button('Stop it')).toBeUndefined();
});
