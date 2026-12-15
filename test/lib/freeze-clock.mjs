// #16374: preload in MCP children so the tool text and the drill's expected text use one clock.
export function freezeClock(now) {
  const RealDate = globalThis.Date;
  const frozen = Number(now);
  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [frozen])); }
    static now() { return frozen; }
  };
  return () => { globalThis.Date = RealDate; };
}

const frozen = Number(process.env.TRANTOR_TEST_FROZEN_TS);
if (Number.isFinite(frozen) && frozen > 0) freezeClock(frozen);
