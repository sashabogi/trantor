// The states of a helper host, what each allows, and the only ways from one to the next (#17989).
// Host and successor are processes; no rule here knows a session id.

/** mutes: hooks and tools of the marked process are off. signals: it may be asked to leave. */
export const STATES = {
  opening:  { mutes: true,  signals: false, reports: false, yieldsLease: false },   // muted only while a watcher lives
  hosting:  { mutes: true,  signals: true,  reports: true,  yieldsLease: true },
  returned: { mutes: false, signals: false, reports: false, yieldsLease: false },
  ended:    { mutes: false, signals: false, reports: false, yieldsLease: false },
};

/** First matching row wins. A dead process is looked at before any successor. */
export const MOVES = [
  { from: "opening",  when: "successor", to: "hosting",  does: "takenOver" },
  { from: "opening",  when: "aloneLate", to: "hosting",  does: "tellNobodyLeads" },   // the process died too: only its reports are left
  { from: "opening",  when: "late",      to: "returned", does: "giveBack" },
  { from: "returned", when: "dead",      to: "ended",    does: "" },
  { from: "returned", when: "successor", to: "hosting",  does: "takenOver" },
  { from: "returned", when: "bound",     to: "ended",    does: "" },
  { from: "hosting",  when: "over",      to: "ended",    does: "" },
];

const HOLDS = {
  dead: facts => !facts.alive,
  successor: facts => facts.successor,
  aloneLate: facts => !facts.alive && facts.late,
  late: facts => facts.late,
  bound: facts => facts.bound,
  over: facts => facts.over,
};

/** The move these facts allow, or null to stay. */
export const moveFrom = (state, facts) => MOVES.find(move => move.from === state && HOLDS[move.when](facts)) ?? null;
