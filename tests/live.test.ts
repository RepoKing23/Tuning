import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEvoScanCsv } from '../src/lib/log/parseEvoScanCsv';
import { DEFAULT_COACH_SETTINGS, PullCoach } from '../src/lib/live/coach';
import type { CoachEvent } from '../src/lib/live/coach';
import { LiveRecorder } from '../src/lib/live/recorder';
import type { LiveSample } from '../src/lib/live/types';

const cfg = { ...DEFAULT_COACH_SETTINGS, cooldownS: 5 };

/** A drive: warm idle, settle at 2500, a full-throttle pull to `toRpm`, lift. */
function drive(opts: { toRpm?: number; knockAt?: number; leanAt?: number; shiftAt?: number; dip?: boolean } = {}): LiveSample[] {
  const out: LiveSample[] = [];
  let t = 0;
  const push = (rpm: number, tps: number, extra: Record<string, number> = {}) => {
    out.push({ t, values: { RPM: rpm, TPS: tps, Speed: rpm / 45, Cooltemp: 88, IAT: 30, WideBandAF: tps > 70 ? 12.5 : 14.7, KnockSum: 0, ...extra } });
    t += 0.1;
  };
  for (let i = 0; i < 20; i++) push(800, 0);
  for (let i = 0; i < 30; i++) push(2500, 20);
  let rpm = 2500;
  const to = opts.toRpm ?? 5600;
  while (rpm < to) {
    rpm += 100;
    const knock = opts.knockAt && rpm >= opts.knockAt && rpm < opts.knockAt + 300 ? 3 : 0;
    const afr = opts.leanAt && rpm >= opts.leanAt ? 14.2 : 12.5;
    const speed = opts.shiftAt && rpm >= opts.shiftAt ? rpm / 33 : rpm / 45;
    const tps = opts.dip && rpm > 4000 && rpm < 4300 ? 40 : 80;
    push(rpm, tps, { KnockSum: knock, WideBandAF: afr, Speed: speed });
  }
  for (let i = 0; i < 100; i++) push(3000, 10);
  return out;
}

function run(samples: LiveSample[]) {
  const coach = new PullCoach(cfg);
  const events: CoachEvent[] = [];
  for (const s of samples) events.push(...coach.push(s));
  return { coach, events, said: events.map((e) => e.text) };
}

describe('pull coach', () => {
  it('walks a clean pull: ready, go, lift, good', () => {
    const { coach, said } = run(drive());
    expect(said.some((t) => t.startsWith('Ready'))).toBe(true);
    const go = said.indexOf('Full throttle now.');
    const lift = said.indexOf('Lift.');
    expect(go).toBeGreaterThanOrEqual(0);
    expect(lift).toBeGreaterThan(go);
    expect(coach.state.pulls).toHaveLength(1);
    expect(coach.state.pulls[0].verdict).toBe('good');
    expect(said.some((t) => /Ready for pull 2/.test(t))).toBe(true);
  });

  it('sounds an alarm the moment knock appears', () => {
    const { coach, events } = run(drive({ knockAt: 4000 }));
    const alarm = events.find((e) => e.kind === 'alarm');
    expect(alarm?.text).toMatch(/Knock/);
    expect(coach.state.pulls[0].verdict).toBe('knock');
  });

  it('sounds a lean alarm at full throttle', () => {
    const { coach, events } = run(drive({ leanAt: 4500 }));
    expect(events.some((e) => e.kind === 'alarm' && /Lean/.test(e.text))).toBe(true);
    expect(coach.state.pulls[0].verdict).toBe('lean');
  });

  it('rejects a pull with a gear change, a lifted pedal, or too little climb', () => {
    expect(run(drive({ shiftAt: 4200 })).coach.state.pulls[0].verdict).toBe('gearChange');
    expect(run(drive({ toRpm: 3000 })).coach.state.pulls[0].verdict).toBe('short');
    // A dip below the WOT threshold ends the pull right there.
    const dipped = run(drive({ dip: true })).coach.state.pulls[0];
    expect(dipped.rpmEnd).toBeLessThan(4300);
  });

  it('waits for a warm engine and cool intake air', () => {
    const cold = drive().map((s) => ({ ...s, values: { ...s.values, Cooltemp: 50 } }));
    const { coach, said } = run(cold);
    expect(said.some((t) => t.startsWith('Full throttle'))).toBe(false);
    expect(coach.state.checks.find((c) => c.id === 'ect')?.state).toBe('wait');

    // An IAT stuck at -40 is "unknown", which warns but does not block.
    const noIat = drive().map((s) => ({ ...s, values: { ...s.values, IAT: -40 } }));
    expect(run(noIat).said).toContain('Full throttle now.');
  });

  it('runs over a real log without stalling', () => {
    const file = 'log-drive-2026.09.02_14.21.59.csv';
    const log = parseEvoScanCsv(readFileSync(resolve(__dirname, '..', 'samples', file), 'utf8'), file);
    const coach = new PullCoach({ ...cfg, minCoolantC: -50 });
    for (let i = 0; i < log.rowCount; i++) {
      const values: Record<string, number> = {};
      for (const ch of log.channels) values[ch.name] = ch.values[i];
      coach.push({ t: log.time[i], values });
    }
    expect(['notReady', 'ready', 'settling', 'go', 'pulling', 'lift', 'cooldown']).toContain(coach.state.phase);
  });
});

describe('live recorder', () => {
  it('writes a session the rest of the app reads as an ordinary log', () => {
    const rec = new LiveRecorder();
    for (const s of drive()) rec.add(s);
    const log = rec.snapshot('session')!;
    expect(log.rowCount).toBe(rec.length);
    expect(log.byName.get('RPM')!.max).toBeGreaterThanOrEqual(5600);
    expect(rec.toCsv().split('\n')[0]).toMatch(/^LogID,LogEntrySeconds,RPM,/);
  });
});
