// The 2.0 transcript (#14327): the turn loop the live chat and a sub-agent's tab both draw. The operator
// is a right-aligned bubble, the agent is plain text, its work is quiet rows that fold away once the
// reply lands, and "Worked for" closes a finished answer. It only draws; scrolling, status and the
// composer stay with the host.
import { Fragment, memo, useMemo, useRef, useSyncExternalStore, type Ref, type ReactNode } from "react";
import { isGeneratedHookFeedback } from "../../features/chat/startupMessages";
import { keepSame } from "../../shared/keepSame";
import { systemMessageMode, watchSystemMessageMode, type SystemMessageMode } from "../../features/chat/prefs";
import { isBusNudge, parseAgentEnvelopes, type AgentEnvelopeItem } from "../../features/chat/agentEnvelopes";
import { HelperLine, HiddenTalk, TalkItems, type TalkView } from "../../features/chat/AgentTalk";
import type { TalkItem, TalkLayout } from "../../features/chat/talkItems";
import { useHelperWords } from "../../features/chat/agentTalkPrefs";
import { AgentEnvelopeRow } from "../../features/chat/AgentEnvelopeRow";
import { group } from "../../features/chat/groupTurns";
import { changedFiles, isDividerTurn, isSessionBoundary, promptFacts, type ToolResult, type Turn } from "../../features/chat/streaming";
import { foldBeforeReply, groupBlocks } from "../../features/chat/toolGroups";
import { AssistantText } from "./Reply";
import { AskedRow, ItemView } from "./ToolItems";
import { UserMessage, type PromptData } from "./UserMessage";
import { parseSystemMessage, SystemMessage } from "./SystemMessage";
import { WorkedFooter } from "./WorkedFooter";

const isAsk = (tool: string | undefined) => tool === "AskUserQuestion";

/** One agent turn: rows and groups, the prose, and the worked-time footer when the answer is done. */
const AgentTurn = memo(function AgentTurn({ turn, results, finished, workedMs }: {
  turn: Turn; results: Record<string, ToolResult>; finished: boolean; workedMs: number | undefined;
}) {
  const items = useMemo(() => foldBeforeReply(groupBlocks(turn.blocks, results), finished), [turn.blocks, results, finished]);
  const lastText = items.reduce((at, it, i) => (it.type === "block" && it.block.kind === "text" ? i : at), -1);
  const reply = turn.blocks.filter(b => b.kind === "text").map(b => b.text).join("\n\n");
  if (items.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {items.map((it, i) => {
        if (it.type === "block" && it.block.kind === "text") return <AssistantText key={i} text={it.block.text} copy={i === lastText ? reply : undefined} />;
        if (it.type === "block" && it.block.kind === "tool" && isAsk(it.block.tool)) {
          return <AskedRow key={i} block={it.block} result={it.block.tool_id ? results[it.block.tool_id] : undefined} />;
        }
        return <ItemView key={i} item={it} />;
      })}
      {finished && <WorkedFooter ms={workedMs} />}
    </div>
  );
});

/** The messages between agents beside these turns (#18959). */
export type TranscriptTalk = { layout: TalkLayout; view: TalkView; hidden: boolean; project: string };

/** What came inside the session itself: words of a helper or another session, or a task's end. Nudges say nothing. */
function Envelopes({ items, ts, mode, helpers }: { items: AgentEnvelopeItem[]; ts?: number; mode: SystemMessageMode; helpers: boolean }) {
  return <>{items.map((item, k) => {
    if (item.nudge) return null;
    if (!item.name) return <AgentEnvelopeRow key={k} item={item} ts={ts} mode={mode} />;
    const at = item.at ? Date.parse(item.at) : ts;
    return helpers ? <HelperLine key={k} session={item.sender ?? "agent"} name={item.name} brief={!item.body.includes("\n")} ts={at} text={item.body} /> : null;
  })}</>;
}

/** The turns as drawn, cut where a message between agents stands, and what stands after which. */
function place(turns: Turn[], talk: TranscriptTalk | undefined) {
  const grouped: Turn[] = [], after = new Map<number, TalkItem[]>();
  const cuts = talk ? [...talk.layout.after.keys()].sort((a, b) => a - b) : [];
  let from = 0;
  for (const cut of talk?.hidden ? cuts.slice(-1) : cuts) {
    grouped.push(...group(turns.slice(from, cut + 1)));
    after.set(grouped.length - 1, talk?.layout.after.get(cut) ?? []);
    from = cut + 1;
  }
  grouped.push(...group(turns.slice(from)));
  return { grouped, after };
}

/** Every turn of the conversation. #14997: memoised apart from its host, whose once-a-second clock while
 *  the agent works used to walk the whole conversation again; and a turn the stream did not touch keeps
 *  its identity, so one new line redraws the turn it belongs to and not every turn above it. */
const Turns = memo(function Turns({ turns, results, working, systemMode, helpers, talk }: { turns: Turn[]; results: Record<string, ToolResult>; working: boolean; systemMode: SystemMessageMode; helpers: boolean; talk?: TranscriptTalk }) {
  const kept = useRef<Turn[]>([]);
  const { grouped, after } = useMemo(() => {
    const placed = place(turns, talk);
    kept.current = keepSame(kept.current, placed.grouped);
    return { grouped: kept.current, after: placed.after };
  }, [turns, talk]);
  const facts = useMemo(() => promptFacts(grouped), [grouped]);
  const changed = useMemo(() => changedFiles(grouped), [grouped]);
  // The answer a prompt got ends at its last agent turn; only that one carries the worked time.
  const lastAnswer = new Map<number, number>();
  let prompt = -1;
  grouped.forEach((t, i) => {
    if (isSessionBoundary(t)) prompt = -1;
    else if (t.role === "user") prompt = i;
    else if (t.role === "assistant") lastAnswer.set(prompt, i);
  });
  const answerOf = (i: number) => {
    let p = i;
    while (p >= 0 && grouped[p].role !== "user") {
      if (isSessionBoundary(grouped[p])) return -1;
      p--;
    }
    return p;
  };
  const between = (i: number) => {
    const items = after.get(i);
    if (!items || !talk) return null;
    return talk.hidden ? <HiddenTalk count={talk.layout.count} project={talk.project} /> : <TalkItems items={items} {...talk.view} newest={items.some(item => item.key === talk.layout.newest) ? talk.layout.newest : null} />;
  };
  const drawTurn = (t: Turn, i: number) => {
          if (t.role === "system" && t.blocks.some(b => b.kind === "system_notice")) {
            if (systemMode === "hide") return null;
            const blocks = t.blocks.filter(b => !isBusNudge(b.text) && !isGeneratedHookFeedback(b.text));
            if (!blocks.length) return null;
            if (systemMode === "compact" && blocks.length > 1) {
              {
                const message = { raw: blocks.map(b => b.text).join("\n\n"), tag: "notices",
                  label: "System", text: `${blocks.length} system messages`, icon: "harness" as const };
                return <SystemMessage message={message} ts={t.ts} mode={systemMode} />;
              }
            }
            return <div>{blocks.map((b, j) => {
              const envelopes = parseAgentEnvelopes(b.text);
              if (envelopes) return <Envelopes key={j} items={envelopes} ts={t.ts} mode={systemMode} helpers={helpers} />;
              const message = parseSystemMessage(b.text) ?? { raw: b.text, tag: "notice", label: "System", text: b.text, icon: "harness" as const };
              return <SystemMessage key={j} message={message} ts={t.ts} mode={systemMode} />;
            })}</div>;
          }
          if (isDividerTurn(t)) {
            return (
              <div>
                {t.blocks.map((b, j) => <div key={j} title={b.text} className="v2-mono my-1 truncate text-center text-v2-small text-[var(--v2-muted)]">{b.text}</div>)}
              </div>
            );
          }
          if (t.role === "user") {
            // A turn that was only a nudge leaves no gap either.
            if (!t.user_authored && t.blocks.every(b => b.kind === "text" && (isBusNudge(b.text) || isGeneratedHookFeedback(b.text)))) return null;
            return (
              <div className="flex min-w-0 flex-col gap-2">
                {t.blocks.map((b, j) => {
                  if (b.kind === "image") return <div key={j} className="text-v2-small text-[var(--v2-muted)]">[image]</div>;
                  if (b.kind !== "text") return null;
                  if (!t.user_authored && (isBusNudge(b.text) || isGeneratedHookFeedback(b.text))) return null;
                  const envelopes = t.user_authored ? null : parseAgentEnvelopes(b.text);
                  if (envelopes) {
                    return systemMode === "hide" ? null : (
                      <div key={j} className="flex min-w-0 flex-col">
                        <Envelopes items={envelopes} ts={t.ts} mode={systemMode} helpers={helpers} />
                      </div>
                    );
                  }
                  const system = t.user_authored ? null : parseSystemMessage(b.text);
                  if (system) return systemMode === "hide" ? null : <SystemMessage key={j} message={system} ts={t.ts} mode={systemMode} />;
                  const data: PromptData = { id: `${i}.${j}`, ts: t.ts, reply: facts[i]?.reply, workedMs: facts[i]?.workedMs, files: changed[i] };
                  return <UserMessage key={j} text={b.text} queued={t.queued} prompt={data} />;
                })}
              </div>
            );
          }
          const owner = answerOf(i);
          const ends = lastAnswer.get(owner) === i;
          return (
            <AgentTurn turn={t} results={results} finished={!(working && i === grouped.length - 1)}
              workedMs={ends && owner >= 0 ? facts[owner]?.workedMs : undefined} />
          );
  };
  return <>{between(-1)}{grouped.map((t, i) => <Fragment key={i}>{drawTurn(t, i)}{between(i)}</Fragment>)}</>;
});

export function Transcript({ turns, results, working = false, scale = 1, children, ref, talk }: {
  ref?: Ref<HTMLDivElement>;
  talk?: TranscriptTalk;
  turns: Turn[]; results: Record<string, ToolResult>;
  /** The newest turn is still being written: its work stays unfolded and it has no footer yet. */
  working?: boolean;
  /** The reading size: the whole transcript zooms, so the 2.0 type scale itself stays fixed. */
  scale?: number;
  children?: ReactNode;
}) {
  const systemMode = useSyncExternalStore(watchSystemMessageMode, systemMessageMode, () => "compact" as const);
  const helpers = useHelperWords();
  return (
    <div ref={ref} data-testid="transcript" className="@container min-w-0" style={scale === 1 ? undefined : { zoom: scale }}>
      <div className="flex min-w-0 flex-col gap-2 px-3 pb-2 pt-3 @[420px]:px-4">
        <Turns turns={turns} results={results} working={working} systemMode={systemMode} helpers={helpers} talk={talk} />
        {children}
      </div>
    </div>
  );
}
