export function underPressure(health, config) {
  const lowAvailable = Number.isFinite(health.memAvailableRatio) && health.memAvailableRatio < 0.05;
  return ['warn', 'critical'].includes(health.pressure) || lowAvailable
    || (Number.isFinite(health.psiSomeAvg10) && health.psiSomeAvg10 > config.psiSomeAvg10);
}

// Do not carry pressure observations over daemon downtime; only the stop cooldown is persisted.
export class PressureWindow {
  constructor() {
    this.since = null;
    this.previousAt = null;
    this.swaps = [];
  }

  sample(health, now, config) {
    const gap = Math.max(config.sampleMs * 2, 10000);
    if (this.previousAt != null && (now < this.previousAt || now - this.previousAt > gap)) {
      this.since = null;
      this.swaps = [];
    }
    this.previousAt = now;
    this.swaps = this.swaps.filter(sample => now - sample.at <= config.swapWindowMs);
    let growth = 0;
    if (Number.isFinite(health.swapUsed) && health.swapUsed >= 0) {
      const baseline = this.swaps[0];
      if (baseline) growth = Math.max(0, health.swapUsed - baseline.bytes);
      if (this.swaps.at(-1)?.at === now) this.swaps.pop();
      this.swaps.push({ at: now, bytes: health.swapUsed });
    } else this.swaps = [];
    const active = underPressure(health, config) || growth > config.swapGrowthBytes;
    if (!active) this.since = null;
    else if (this.since == null) this.since = now;
    return { active, sustained: active && now - this.since >= config.pressureMs, swapGrowthBytes: growth };
  }
}
