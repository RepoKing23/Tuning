import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEvoScanCsv } from '../src/lib/log/parseEvoScanCsv';
import { assessChannels } from '../src/lib/log/channelHealth';
import { parseDefinitionXml } from '../src/lib/rom/parseDefinitionXml';
import { readTable } from '../src/lib/rom/readTable';
import { perLogLoadScales } from '../src/lib/log/loadScale';
import { axisWeights, valueAtTime } from '../src/lib/tune/binning';
import { DEFAULT_VEHICLE, saeCorrectionFactor } from '../src/lib/dyno/dyno';
import type { DynoPull } from '../src/lib/dyno/dyno';
import { advanceCeiling } from '../src/lib/tune/profiles';
import { recommendTiming } from '../src/lib/tune/timing';
import {
  binWot, compareTimingSweep, DEFAULT_WOT_AFR_OPTIONS, DEFAULT_WOT_OPTIONS, extractWotPulls,
  OPPORTUNITY_ORDER, powerOpportunities, recommendWotAfr,
} from '../src/lib/tune/wot';
import type { WotPull, WotSample } from '../src/lib/tune/wot';

const root = resolve(__dirname, '..');
const rom = new Uint8Array(readFileSync(resolve(root, 'samples/stock_2.bin')));
const def = parseDefinitionXml(readFileSync(resolve(root, 'samples/54740002-LancerX-MUT-v2_2.xml'), 'utf8'));
const tableNamed = (name: string) => {
  const t = def.tables.find((d) => d.name === name);
  if (!t) throw new Error(`no table "${name}"`);
  return readTable(rom, def, t);
};
const spark = tableNamed('High Octane Spark Map');
const afrMap = tableNamed('AFR Map warm');

const logs = ['log-drive-2026.09.02_14.21.59.csv', 'log-drive-2026.09.02_14.28.42.csv'].map((f) =>
  parseEvoScanCsv(readFileSync(resolve(root, 'samples', f), 'utf8'), f),
);
const scales = perLogLoadScales(logs, afrMap);
const inputs = logs.map((log) => ({
  log, health: assessChannels(log), loadScale: scales.byLog.get(log.id)!.factor,
}));
const real = extractWotPulls(inputs, DEFAULT_WOT_OPTIONS, { vehicle: DEFAULT_VEHICLE });

describe('helpers', () => {
  it('splits a value between its two breakpoints, summing to one', () => {
    const w = axisWeights([70, 80, 90], 75);
    expect(w).toEqual([{ i: 0, w: 0.5 }, { i: 1, w: 0.5 }]);
    expect(axisWeights([70, 80, 90], 95)).toEqual([{ i: 2, w: 1 }]);
    for (const v of [71, 79.9, 84, 88]) {
      expect(axisWeights([70, 80, 90], v).reduce((a, b) => a + b.w, 0)).toBeCloseTo(1);
    }
  });

  it('never blends a railed wideband value into a reading', () => {
    const time = new Float64Array([0, 0.2, 0.4]);
    const afr = new Float64Array([12.5, 99.9, 12.6]);
    const ok = (v: number) => v >= 8 && v <= 22;
    expect(valueAtTime(afr, time, 0.1, ok)).toBeNaN();
    expect(valueAtTime(new Float64Array([12, 13, 14]), time, 0.1, ok)).toBeCloseTo(12.5);
  });

  it('weather-corrects to SAE standard air', () => {
    expect(saeCorrectionFactor(25, 99)).toBeCloseTo(1, 3);
    // Hot, thin air makes less power, so the correction scales it up.
    expect(saeCorrectionFactor(40, 95)).toBeGreaterThan(1.03);
    expect(saeCorrectionFactor(5, 102)).toBeLessThan(1);
    expect(saeCorrectionFactor(NaN, 101)).toBe(1);
  });

  it('checks load scale per log', () => {
    expect(scales.byLog.size).toBe(2);
    for (const s of scales.byLog.values()) expect([1, 2]).toContain(s.factor);
  });
});

describe('WOT pull extraction on the real logs', () => {
  it('finds the full-throttle pulls and only full-throttle samples', () => {
    expect(real.pulls.length).toBeGreaterThanOrEqual(5);
    for (const p of real.pulls) {
      expect(p.rpmEnd - p.rpmStart).toBeGreaterThanOrEqual(DEFAULT_WOT_OPTIONS.minRpmSpan);
      for (const s of p.samples) expect(s.tps).toBeGreaterThan(70);
    }
    // The dyno reads most of them, and reads a believable NA 4B11.
    const read = real.pulls.filter((p) => p.dyno);
    expect(read.length).toBeGreaterThan(0);
    for (const p of read) expect(p.dyno!.peakPowerKw / 0.7457).toBeLessThan(200);
  });

  it('flags the logged -40 °C IAT as missing rather than using it', () => {
    for (const p of real.pulls) expect(p.iatC).toBeNaN();
    expect(real.notes.join(' ')).toMatch(/-40/);
  });

  it('puts every knocking cell first in the opportunity ranking', () => {
    const map = powerOpportunities(real.pulls, spark);
    expect(map.counts.knock).toBeGreaterThan(0);
    const order = map.ranked.map((o) => OPPORTUNITY_ORDER.indexOf(o.kind));
    for (let i = 1; i < order.length; i++) expect(order[i]).toBeGreaterThanOrEqual(order[i - 1]);
    // No cell that knocked is ever offered as headroom.
    const cells = binWot(real.pulls, spark.x.values, spark.y.values);
    for (const o of map.grid.flat()) {
      if (cells[o.row][o.col].knock > 0) expect(o.kind).toBe('knock');
    }
  });

  it('never leans a cell that knocked, and never past the lean limit', () => {
    const rec = recommendWotAfr(real.pulls, afrMap);
    const cells = binWot(real.pulls, afrMap.x.values, afrMap.y.values);
    expect(rec.status).toBe('ok');
    for (const [key, s] of rec.suggestions) {
      const [r, c] = key.split(',').map(Number);
      if (cells[r][c].knock > 0) expect(s.delta).toBeLessThan(0);
      expect(s.value).toBeLessThanOrEqual(DEFAULT_WOT_AFR_OPTIONS.leanLimitAfr + 1e-9);
    }
  });
});

// --- synthetic pulls ---------------------------------------------------------

function pull(opts: {
  id: string; torque: (rpm: number) => number; timing: number; knockAt?: number;
  afr?: number; target?: number; load?: number;
}): WotPull {
  const samples: WotSample[] = [];
  const points: DynoPull['points'] = [];
  for (let rpm = 3000, t = 0; rpm <= 6000; rpm += 50, t += 0.05) {
    samples.push({
      t, rpm, load: opts.load ?? 95, tps: 80, afr: opts.afr ?? 12.0, target: opts.target ?? 12.0,
      timing: opts.timing, knock: opts.knockAt !== undefined && Math.abs(rpm - opts.knockAt) < 1 ? 3 : 0,
      iat: 30,
    });
    const tq = opts.torque(rpm);
    points.push({ time: t, rpm, speedKmh: rpm / 40, torqueNm: tq, powerKw: (tq * rpm * 2 * Math.PI) / 60000 });
  }
  return {
    id: opts.id, logId: opts.id, logName: opts.id, startTime: 0, endTime: 3, rpmStart: 3000, rpmEnd: 6000,
    samples, knockCounts: samples.reduce((n, s) => n + s.knock, 0), iatC: 30, afrMin: 12, afrMax: 12,
    dyno: {
      id: opts.id, logId: opts.id, logName: opts.id, startTime: 0, endTime: 3, rpmStart: 3000, rpmEnd: 6000,
      rpmPerKmh: 40, points, peakPowerKw: 0, peakPowerRpm: 0, peakTorqueNm: 0, peakTorqueRpm: 0,
      iatC: 30, baroKpa: 101.3, correctionFactor: 1, warnings: [],
    },
  };
}

describe('timing sweep', () => {
  const base = [pull({ id: 'b1', torque: () => 180, timing: 24 }), pull({ id: 'b2', torque: () => 180.5, timing: 24 })];

  it('suggests more advance where a degree bought torque', () => {
    const test = [pull({ id: 't', torque: () => 186, timing: 25 })];
    const r = compareTimingSweep(base, test, spark);
    expect(r.status).toBe('ok');
    expect(r.bands.every((b) => b.verdict === 'gaining')).toBe(true);
    for (const [key, s] of r.recommendation.suggestions) {
      const c = Number(key.split(',')[1]);
      expect(s.delta).toBeGreaterThan(0);
      expect(s.value).toBeLessThanOrEqual(advanceCeiling(spark.x.values[c]) + 1e-9);
    }
  });

  it('gives the degree back where it made no measurable torque', () => {
    const test = [pull({ id: 't', torque: () => 180.3, timing: 25 })];
    const r = compareTimingSweep(base, test, spark);
    expect(r.bands.every((b) => b.verdict === 'flat')).toBe(true);
    expect(r.recommendation.suggestions.size).toBeGreaterThan(0);
    for (const s of r.recommendation.suggestions.values()) expect(s.delta).toBeLessThan(0);
  });

  it('pulls timing out of a band that knocked, whatever it gained', () => {
    const test = [pull({ id: 't', torque: () => 190, timing: 25, knockAt: 4500 })];
    const r = compareTimingSweep(base, test, spark);
    const band = r.bands.find((b) => b.rpm === 4500)!;
    expect(band.verdict).toBe('knock');
    const rows = spark.y.values.map((v, i) => [v, i] as const).filter(([v]) => Math.abs(v - 4500) <= 250);
    for (const [, r0] of rows) {
      for (const [key, s] of r.recommendation.suggestions) {
        if (Number(key.split(',')[0]) === r0) expect(s.delta).toBeLessThan(0);
      }
    }
  });

  it('measures run-to-run noise from repeated baseline pulls', () => {
    const noisy = [pull({ id: 'b1', torque: () => 180, timing: 24 }), pull({ id: 'b2', torque: () => 185.4, timing: 24 })];
    const r = compareTimingSweep(noisy, [pull({ id: 't', torque: () => 186, timing: 25 })], spark);
    expect(r.noisePct).toBeGreaterThan(2.5);
    // A 1.7% gain is not distinguishable from 3% noise.
    expect(r.bands.some((b) => b.verdict === 'gaining')).toBe(false);
  });
});

describe('WOT AFR assistant', () => {
  it('leans toward best power only where the fuelling tracks the target', () => {
    const tracking = pull({ id: 'a', torque: () => 180, timing: 24, afr: 11.6, target: 11.6 });
    const rec = recommendWotAfr([tracking], afrMap);
    expect(rec.suggestions.size).toBeGreaterThan(0);
    for (const s of rec.suggestions.values()) {
      expect(s.delta).toBeGreaterThan(0);
      expect(s.delta).toBeLessThanOrEqual(DEFAULT_WOT_AFR_OPTIONS.stepAfr + 0.05);
    }

    const offTarget = pull({ id: 'b', torque: () => 180, timing: 24, afr: 12.6, target: 11.6 });
    const held = recommendWotAfr([offTarget], afrMap);
    for (const s of held.suggestions.values()) expect(s.delta).toBeLessThanOrEqual(0);
    expect(held.notes.join(' ')).toMatch(/off the commanded target/);
  });

  it('refuses to work without a wideband', () => {
    const noWb = pull({ id: 'c', torque: () => 180, timing: 24, afr: NaN });
    expect(recommendWotAfr([noWb], afrMap).status).toBe('blocked');
  });
});

describe('timing recommender safety fixes', () => {
  // A pull climbing 1500 rpm/s — rejected by the steady-state filter — that
  // knocks at high load.
  const header = 'LogEntrySeconds,RPM,Load,TPS,TimingAdv,KnockSum,Cooltemp\n';
  const rows: string[] = [];
  for (let i = 0; i < 400; i++) {
    const t = i * 0.1;
    // Long steady cruise in one cell, then a fast pull through the same column.
    const steady = i < 300;
    const rpm = steady ? 3500 + (i % 5) * 10 : 3000 + (i - 300) * 150;
    const knock = !steady && rpm >= 3400 && rpm <= 3700 ? 1 + (i - 300) : 0;
    rows.push(`${t.toFixed(2)},${rpm},90,${steady ? 60 : 80},24,${knock},88`);
  }
  const log = parseEvoScanCsv(header + rows.join('\n'), 'pull.csv');
  const input = [{ log, health: assessChannels(log) }];

  it('counts knock that happened during an rpm climb, and never advances there', () => {
    const rec = recommendTiming(input, spark, { profile: 'power', minSamples: 12, intensity: 1, timeRange: null });
    const r = spark.y.values.indexOf(3500);
    const c = spark.x.values.indexOf(90);
    const s = rec.suggestions.get(`${r},${c}`);
    expect(s).toBeDefined();
    expect(s!.delta).toBeLessThan(0);
    // And no neighbour of a knocking cell gets advance.
    for (const [key, sug] of rec.suggestions) {
      const [rr, cc] = key.split(',').map(Number);
      if (Math.abs(rr - r) <= 1 && Math.abs(cc - c) <= 1) expect(sug.delta).toBeLessThanOrEqual(0);
    }
  });

  it('leaves room above the stock map in the WOT region', () => {
    // The old ceiling sat below stock: 15° at 100 Ev% against 22-26° stock.
    const c = spark.x.values.indexOf(100);
    const stockMax = Math.max(...spark.values.map((row) => row[c]));
    expect(advanceCeiling(100)).toBeGreaterThan(stockMax);
  });
});

describe('WOT ignition timing', () => {
  it('retards knocking cells and only test-advances clean cells away from knock', async () => {
    const { recommendWotTiming } = await import('../src/lib/tune/wot');
    const rec = recommendWotTiming(real.pulls, spark, logs);
    const cells = binWot(real.pulls, spark.x.values, spark.y.values);
    expect(rec.retardKeys.size).toBeGreaterThan(0);
    for (const [key, s] of rec.suggestions) {
      const [r, c] = key.split(',').map(Number);
      if (rec.retardKeys.has(key)) { expect(s.delta).toBeLessThan(0); continue; }
      expect(s.delta).toBe(1);
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
        expect(cells[r + dr]?.[c + dc]?.knock ?? 0).toBe(0);
      }
    }
    // Octane is an empty column in these logs, and that is reported.
    expect(rec.notes.join(' ')).toMatch(/Octane is not logged/);
    console.log(rec.message);
  });

  it('ignores knock the knock assistant judged phantom', async () => {
    const { recommendWotTiming } = await import('../src/lib/tune/wot');
    const rec = recommendWotTiming(real.pulls, spark, logs, {
      ...(await import('../src/lib/tune/wot')).DEFAULT_WOT_TIMING_OPTIONS,
      isPhantom: () => true,
    });
    expect(rec.retardKeys.size).toBe(0);
  });
});
