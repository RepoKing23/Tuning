import type { ChannelHealth } from '../log/channelHealth';
import { isPlausible } from '../log/channelMeta';
import type { LogFile } from '../log/types';
import { autoThreshold, findRuns, runDyno, trimToClimb, DEFAULT_DYNO_OPTIONS } from '../dyno/dyno';
import type { DynoOptions, DynoPull, VehicleSpec } from '../dyno/dyno';
import { clampAndQuantise } from '../rom/readTable';
import type { TableData } from '../rom/readTable';
import { axisWeights, median, valueAtTime, WIDEBAND_LAG_S } from './binning';
import { advanceCeiling } from './profiles';
import { blocked } from './types';
import type { CellSuggestion, Recommendation } from './types';

/**
 * Full-throttle analysis: where the engine makes its power, and where more is
 * available.
 *
 * The steady-state analyses deliberately throw pulls away — a pull is one long
 * rpm transient, and averaging transients is wrong for cruise fuelling. But a
 * pull is the only place WOT is ever measured, so this module works on pulls
 * alone, and treats them the way they need to be treated:
 *
 *  - each sample is split between the cells around it, as the ECU interpolates,
 *    rather than snapped to one, because at 5 samples a second a pull crosses a
 *    cell in two or three samples;
 *  - the wideband is shifted back by its transport delay, because in a pull the
 *    engine has moved on by the time the exhaust reaches the sensor;
 *  - knock is counted on every sample and spread to every cell it touches.
 *
 * Nothing here finds power by assumption. The AFR assistant only moves targets
 * where the measured mixture already tracks them; the timing sweep only keeps
 * advance that the dyno shows was worth having.
 */

export interface WotInput {
  log: LogFile;
  health: Map<string, ChannelHealth>;
  /** Multiplier taking this log's Load into the ROM's Ev%. */
  loadScale?: number;
}

export interface WotOptions {
  /** Wideband transport delay to undo, seconds. */
  wbLagSeconds: number;
  /** Throttle at or above this counts as WOT; null uses 95% of each log's highest. */
  minThrottle: number | null;
  /** A pull must climb at least this far. */
  minRpmSpan: number;
  /** And last at least this long. */
  minSeconds: number;
}

export const DEFAULT_WOT_OPTIONS: WotOptions = {
  wbLagSeconds: WIDEBAND_LAG_S,
  minThrottle: null,
  minRpmSpan: 800,
  minSeconds: 1.0,
};

export interface WotSample {
  t: number;
  rpm: number;
  /** In the ROM's Ev%, load scale applied. */
  load: number;
  tps: number;
  /** Lag-corrected wideband, NaN when railed or not logged. */
  afr: number;
  /** ECU commanded AFR. */
  target: number;
  /** Ignition advance the ECU actually ran, after all its corrections. */
  timing: number;
  /** KnockSum counts added at this sample. */
  knock: number;
  /** °C, NaN when not logged or the sensor reads its -40 "missing" value. */
  iat: number;
}

export interface WotPull {
  id: string;
  logId: string;
  logName: string;
  startTime: number;
  endTime: number;
  rpmStart: number;
  rpmEnd: number;
  samples: WotSample[];
  knockCounts: number;
  iatC: number;
  afrMin: number;
  afrMax: number;
  /** The dyno's reading of the same stretch, when it could make one. */
  dyno: DynoPull | null;
}

export interface WotExtraction {
  pulls: WotPull[];
  notes: string[];
}

/** Find every WOT pull and resample its channels onto the time base that matters. */
export function extractWotPulls(
  inputs: WotInput[],
  options: WotOptions = DEFAULT_WOT_OPTIONS,
  dyno?: { vehicle: VehicleSpec; options?: Partial<DynoOptions> },
): WotExtraction {
  const notes: string[] = [];
  const pulls: WotPull[] = [];

  for (const { log, loadScale } of inputs) {
    const missing = ['RPM', 'Speed', 'TPS', 'Load'].filter((c) => !log.byName.get(c)?.n);
    if (missing.length) {
      notes.push(`${log.name}: skipped — ${missing.join(', ')} not logged.`);
      continue;
    }
    const threshold = options.minThrottle ?? autoThreshold(log);
    if (!Number.isFinite(threshold) || threshold < 40) {
      notes.push(`${log.name}: throttle never went past ${Number.isFinite(threshold) ? threshold.toFixed(0) : '?'}%, so there is no WOT pull.`);
      continue;
    }

    const scale = loadScale ?? 1;
    const ch = (n: string) => log.byName.get(n);
    const load = ch('Load')!.values;
    const tps = ch('TPS')!.values;
    const wb = ch('WideBandAF');
    const target = ch('Target_AFR');
    const timing = ch('TimingAdv');
    const knock = ch('KnockSum');
    const iat = ch('IAT');
    const afrOk = (v: number) => isPlausible('WideBandAF', v);

    let index = 0;
    for (const raw of findRuns(log, threshold)) {
      const run = trimToClimb(raw);
      if (run.length < 3) continue;
      const span = run[run.length - 1].rpm - run[0].rpm;
      const secs = run[run.length - 1].t - run[0].t;
      if (span < options.minRpmSpan || secs < options.minSeconds) continue;

      const samples: WotSample[] = run.map((s) => {
        const i = s.i;
        const k = knock && i > 0 ? knock.values[i] - knock.values[i - 1] : 0;
        const iv = iat ? iat.values[i] : NaN;
        return {
          t: s.t,
          rpm: s.rpm,
          load: load[i] * scale,
          tps: tps[i],
          afr: wb
            ? options.wbLagSeconds > 0
              ? valueAtTime(wb.values, log.time, s.t + options.wbLagSeconds, afrOk)
              : afrOk(wb.values[i]) ? wb.values[i] : NaN
            : NaN,
          target: target && isPlausible('Target_AFR', target.values[i]) ? target.values[i] : NaN,
          timing: timing ? timing.values[i] : NaN,
          knock: Number.isFinite(k) && k > 0 ? k : 0,
          iat: isPlausible('IAT', iv) ? iv : NaN,
        };
      });

      const afrs = samples.map((s) => s.afr).filter(Number.isFinite);
      const iats = samples.map((s) => s.iat).filter(Number.isFinite);
      pulls.push({
        id: `${log.id}#wot${index++}`,
        logId: log.id,
        logName: log.name,
        startTime: run[0].t,
        endTime: run[run.length - 1].t,
        rpmStart: run[0].rpm,
        rpmEnd: run[run.length - 1].rpm,
        samples,
        knockCounts: samples.reduce((n, s) => n + s.knock, 0),
        iatC: iats.length ? median(iats) : NaN,
        afrMin: afrs.length ? Math.min(...afrs) : NaN,
        afrMax: afrs.length ? Math.max(...afrs) : NaN,
        dyno: null,
      });
    }

    if (log.sampleInterval > 0.1) {
      notes.push(
        `${log.name} logged at ${(1 / log.sampleInterval).toFixed(0)} samples/s. A pull crosses ` +
          'each map cell in a few samples at that rate. Logging only RPM, Load, TPS, Speed, ' +
          'TimingAdv, KnockSum, WideBandAF, Target_AFR and IAT roughly triples it.',
      );
    }
    if (iat && iat.n > 0 && !pulls.some((p) => p.logId === log.id && Number.isFinite(p.iatC))) {
      notes.push(
        `${log.name}: IAT reads an implausible value (the ECU reports -40 °C when it has no ` +
          'reading), so heat soak cannot be judged and the dyno cannot weather-correct.',
      );
    }
  }

  if (dyno && pulls.length) {
    const logs = inputs.map((i) => i.log);
    const result = runDyno(logs, dyno.vehicle, {
      ...DEFAULT_DYNO_OPTIONS,
      ...dyno.options,
      minRpmSpan: Math.min(options.minRpmSpan, dyno.options?.minRpmSpan ?? Infinity),
      minThrottle: options.minThrottle,
    });
    for (const p of pulls) {
      // Same run detector, so a dyno pull and a WOT pull of the same stretch
      // overlap almost exactly.
      p.dyno = result.pulls.find(
        (d) => d.logId === p.logId && d.startTime < p.endTime && d.endTime > p.startTime,
      ) ?? null;
    }
  }

  return { pulls, notes };
}

// --- per-cell statistics ------------------------------------------------------

export interface WotCell {
  /** Sum of interpolation weights: roughly, samples' worth of time spent here. */
  weight: number;
  /** Weighted mean of each channel, NaN when no weight carried it. */
  afr: number;
  target: number;
  timing: number;
  /** Weight behind the AFR mean, which railed samples do not contribute to. */
  afrWeight: number;
  /** Knock counts from samples that touched this cell. */
  knock: number;
  iatMax: number;
}

/**
 * Bin pulls onto a table's axes with the same bilinear weighting the ECU uses
 * to read it. x is load, y is rpm, as in every 4B11 fuel and spark map.
 */
export function binWot(pulls: WotPull[], xAxis: number[], yAxis: number[]): WotCell[][] {
  type Acc = {
    weight: number; afrW: number; afr: number; tgtW: number; tgt: number;
    timW: number; tim: number; knock: number; iatMax: number;
  };
  const acc: Acc[][] = yAxis.map(() =>
    xAxis.map(() => ({ weight: 0, afrW: 0, afr: 0, tgtW: 0, tgt: 0, timW: 0, tim: 0, knock: 0, iatMax: NaN })),
  );

  for (const p of pulls) {
    for (const s of p.samples) {
      const wx = axisWeights(xAxis, s.load);
      const wy = axisWeights(yAxis, s.rpm);
      for (const a of wy) {
        for (const b of wx) {
          const w = a.w * b.w;
          if (w <= 0) continue;
          const c = acc[a.i][b.i];
          c.weight += w;
          if (Number.isFinite(s.afr)) { c.afrW += w; c.afr += w * s.afr; }
          if (Number.isFinite(s.target)) { c.tgtW += w; c.tgt += w * s.target; }
          if (Number.isFinite(s.timing)) { c.timW += w; c.tim += w * s.timing; }
          // Knock is not shared out by weight: a cell the ECU was reading at
          // all when it knocked carries the whole event. Over-attributing knock
          // costs a degree; under-attributing it costs an engine.
          if (s.knock > 0 && w >= 0.15) c.knock += s.knock;
          if (Number.isFinite(s.iat)) c.iatMax = Number.isFinite(c.iatMax) ? Math.max(c.iatMax, s.iat) : s.iat;
        }
      }
    }
  }

  return acc.map((row) =>
    row.map((c) => ({
      weight: c.weight,
      afr: c.afrW > 0 ? c.afr / c.afrW : NaN,
      afrWeight: c.afrW,
      target: c.tgtW > 0 ? c.tgt / c.tgtW : NaN,
      timing: c.timW > 0 ? c.tim / c.timW : NaN,
      knock: c.knock,
      iatMax: c.iatMax,
    })),
  );
}

// --- where power can improve --------------------------------------------------

export type OpportunityKind =
  | 'knock' | 'lean' | 'ecuPulling' | 'rich' | 'headroom' | 'atCeiling' | 'ok' | 'unlogged';

export interface Opportunity {
  kind: OpportunityKind;
  row: number;
  col: number;
  rpm: number;
  load: number;
  /** Short label for the grid. */
  title: string;
  /** What was measured and what to do about it. */
  detail: string;
  /** Higher sorts first within a kind. */
  score: number;
}

export interface OpportunityOptions {
  /** AFR a 4B11 NA makes best power at on pump fuel. */
  bestPowerAfr: number;
  /** Leaner than this at WOT is a safety problem, not an opportunity. */
  leanLimitAfr: number;
  /** Cell weight below this is not enough to say anything. */
  minWeight: number;
}

export const DEFAULT_OPPORTUNITY_OPTIONS: OpportunityOptions = {
  bestPowerAfr: 12.6,
  leanLimitAfr: 13.2,
  minWeight: 1.0,
};

/** Severity order: safety first, then the gains, then the rest. */
export const OPPORTUNITY_ORDER: OpportunityKind[] = [
  'knock', 'lean', 'rich', 'headroom', 'ecuPulling', 'atCeiling', 'ok', 'unlogged',
];

export interface OpportunityMap {
  grid: Opportunity[][];
  /** Every logged cell, safety problems first, then biggest gains. */
  ranked: Opportunity[];
  counts: Record<OpportunityKind, number>;
}

/**
 * Classify every spark map cell by what the WOT logs say could be gained there.
 *
 * Timing the ECU ran is compared with the map rather than assumed equal to it:
 * the logged advance is after knock control, IAT and MIVEC corrections, so a
 * cell running well below its map value is one where adding map timing buys
 * nothing — something downstream is already taking it away.
 */
export function powerOpportunities(
  pulls: WotPull[],
  spark: TableData,
  options: OpportunityOptions = DEFAULT_OPPORTUNITY_OPTIONS,
): OpportunityMap {
  const loadAxis = spark.x.values;
  const rpmAxis = spark.y.values;
  const cells = binWot(pulls, loadAxis, rpmAxis);
  const counts = Object.fromEntries(OPPORTUNITY_ORDER.map((k) => [k, 0])) as Record<OpportunityKind, number>;

  const grid = cells.map((row, r) =>
    row.map((cell, c): Opportunity => {
      const rpm = rpmAxis[r];
      const load = loadAxis[c];
      const map = spark.values[r][c];
      const base = { row: r, col: c, rpm, load };
      const make = (kind: OpportunityKind, title: string, detail: string, score: number): Opportunity => {
        counts[kind]++;
        return { ...base, kind, title, detail, score };
      };

      if (cell.weight < options.minWeight) {
        return make('unlogged', '', 'No full-throttle data here yet.', 0);
      }

      const where = `${rpm} rpm, ${load} Ev%`;
      if (cell.knock > 0) {
        return make(
          'knock', `K${cell.knock}`,
          `${where}: ${cell.knock} knock count(s) during pulls. Fix this before chasing power — ` +
            'pull 1-2° here (Knock tab), or richen the WOT target slightly to cool the charge.',
          100 + cell.knock,
        );
      }
      if (Number.isFinite(cell.afr) && cell.afr > options.leanLimitAfr) {
        return make(
          'lean', cell.afr.toFixed(1),
          `${where}: measured ${cell.afr.toFixed(2)} AFR at full throttle, leaner than ` +
            `${options.leanLimitAfr}. Lean WOT raises combustion temperature and knock risk; ` +
            'correct the fuelling (AFR tab) before any timing work.',
          90 + cell.afr,
        );
      }
      if (Number.isFinite(cell.afr) && cell.afr < options.bestPowerAfr - 0.3) {
        const gain = Math.min(4, (options.bestPowerAfr - cell.afr) * 2);
        return make(
          'rich', cell.afr.toFixed(1),
          `${where}: running ${cell.afr.toFixed(2)} AFR. An NA 4B11 makes best power around ` +
            `${options.bestPowerAfr}, so this is richer than it needs to be — typically worth ` +
            `1-${gain.toFixed(0)}% here. The WOT AFR assistant leans the target in safe steps.`,
          50 + gain * 10 + cell.weight,
        );
      }
      if (Number.isFinite(cell.timing) && map - cell.timing > 2.5) {
        return make(
          'ecuPulling', `-${(map - cell.timing).toFixed(0)}°`,
          `${where}: the map holds ${map}° but the ECU ran ${cell.timing.toFixed(1)}°. Knock ` +
            'control, IAT or cam corrections are removing timing, so adding more to the map ' +
            'here would be taken away again. Find out which (cooler intake, octane) first.',
          20 + (map - cell.timing),
        );
      }
      const room = advanceCeiling(load) - map;
      if (room >= 1) {
        return make(
          'headroom', `+${Math.floor(room)}°`,
          `${where}: knock-free at ${map}° with ${room.toFixed(0)}° to the safety ceiling. A ` +
            'candidate for the timing sweep: advance 1°, pull, and let the dyno say whether it ' +
            'made more torque.',
          30 + Math.min(room, 4) + cell.weight,
        );
      }
      if (room < 1) {
        return make('atCeiling', '', `${where}: knock-free, at the safety ceiling (${map}°).`, 0);
      }
      return make('ok', '', `${where}: nothing to change.`, 0);
    }),
  );

  const ranked = grid
    .flat()
    .filter((o) => o.kind !== 'unlogged' && o.kind !== 'ok' && o.kind !== 'atCeiling')
    .sort((a, b) =>
      OPPORTUNITY_ORDER.indexOf(a.kind) - OPPORTUNITY_ORDER.indexOf(b.kind) || b.score - a.score,
    );

  return { grid, ranked, counts };
}

// --- WOT AFR target assistant -------------------------------------------------

export interface WotAfrOptions {
  bestPowerAfr: number;
  /** Largest move of one target in one pass, AFR. */
  stepAfr: number;
  /** Never command a WOT target leaner than this. */
  leanLimitAfr: number;
  /**
   * Measured AFR must be within this of the commanded target before the target
   * is moved. If the fuelling does not follow the target, changing the target
   * changes nothing that matters — and assuming it does is how engines run lean.
   */
  trackTolerancePct: number;
  /** Above this intake temperature, leave targets alone: hot air knocks sooner. */
  maxIatC: number;
  minWeight: number;
}

export const DEFAULT_WOT_AFR_OPTIONS: WotAfrOptions = {
  bestPowerAfr: 12.6,
  stepAfr: 0.2,
  leanLimitAfr: 13.0,
  trackTolerancePct: 4,
  maxIatC: 55,
  minWeight: 1.0,
};

/**
 * Move the WOT cells of the AFR map toward best-power mixture, one small step a
 * pass, and only where the logs show it is safe and that the fuelling follows.
 */
export function recommendWotAfr(
  pulls: WotPull[],
  afrMap: TableData,
  options: WotAfrOptions = DEFAULT_WOT_AFR_OPTIONS,
): Recommendation {
  if (pulls.length === 0) return blocked('No WOT pulls found. Hold full throttle in one gear from low rpm to near the redline.');
  if (afrMap.def.dims !== '3D') return blocked(`${afrMap.def.name} is not a 3D AFR map.`);
  if (!pulls.some((p) => p.samples.some((s) => Number.isFinite(s.afr)))) {
    return blocked(
      'None of the pulls carry a usable wideband reading. WOT targets can only be moved when ' +
        'the actual mixture is measured — without it this would be guessing at the leanest ' +
        'thing the engine will tolerate.',
    );
  }

  const cells = binWot(pulls, afrMap.x.values, afrMap.y.values);
  const suggestions = new Map<string, CellSuggestion>();
  let held = 0, hot = 0, starved = 0, skipped = 0, knockRich = 0, leanCapped = 0;

  for (let r = 0; r < cells.length; r++) {
    for (let c = 0; c < cells[r].length; c++) {
      const cell = cells[r][c];
      if (cell.weight < options.minWeight) { if (cell.weight > 0) starved++; continue; }
      const current = afrMap.values[r][c];
      let next = current;
      let reason = '';

      if (cell.knock > 0) {
        if (current > 11.8) {
          next = current - options.stepAfr;
          knockRich++;
          reason =
            `${cell.knock} knock count(s) here during pulls. Richer by ${options.stepAfr} AFR to ` +
            'cool the charge while the timing is sorted out — this is safety, not power.';
        }
      } else if (current > options.leanLimitAfr) {
        next = options.leanLimitAfr;
        leanCapped++;
        reason = `target ${current.toFixed(2)} is leaner than the ${options.leanLimitAfr} WOT limit.`;
      } else if (cell.afrWeight < options.minWeight || !Number.isFinite(cell.afr) || !Number.isFinite(cell.target)) {
        starved++;
        continue;
      } else if (Math.abs(cell.afr / cell.target - 1) * 100 > options.trackTolerancePct) {
        held++;
        continue;
      } else if (Number.isFinite(cell.iatMax) && cell.iatMax > options.maxIatC) {
        hot++;
        continue;
      } else if (current < options.bestPowerAfr - 0.05) {
        next = Math.min(options.bestPowerAfr, current + options.stepAfr);
        reason =
          `knock-free, measured ${cell.afr.toFixed(2)} against a ${cell.target.toFixed(2)} target ` +
          `(fuelling follows the target). Leaning ${current.toFixed(2)} → ${next.toFixed(2)} toward ` +
          `best power at ${options.bestPowerAfr}.`;
      } else {
        skipped++;
        continue;
      }

      const value = clampAndQuantise(afrMap.scaling, next, afrMap.values);
      if (value === current) { skipped++; continue; }
      suggestions.set(`${r},${c}`, {
        value,
        delta: value - current,
        confidence: cell.knock > 0 ? 0.9 : Math.min(1, cell.weight / 6),
        samples: Math.round(cell.weight),
        knock: cell.knock,
        reason,
      });
    }
  }

  const notes: string[] = [];
  if (held > 0) {
    notes.push(
      `${held} cell(s) were left alone because the measured AFR there is more than ` +
        `${options.trackTolerancePct}% off the commanded target. Moving a target the fuelling ` +
        'does not follow changes nothing — fix the fuel map or MAF first (AFR tab), re-log, and ' +
        'these cells will be judged again.',
    );
  }
  if (hot > 0) {
    notes.push(`${hot} cell(s) saw intake air above ${options.maxIatC} °C and were not leaned: hot air knocks sooner.`);
  }
  if (knockRich > 0) {
    notes.push(`${knockRich} cell(s) knocked and were made richer, not leaner.`);
  }
  if (leanCapped > 0) {
    notes.push(`${leanCapped} cell(s) had a target leaner than ${options.leanLimitAfr} and were brought back.`);
  }
  if (starved > 0) {
    notes.push(`${starved} cell(s) were touched by a pull but not enough to judge. More pulls fill them in.`);
  }
  notes.push(
    'One step at a time: apply, flash, do two or three pulls, and check the dyno and knock ' +
      'before the next. Stop where power stops rising — that is best power for your engine, ' +
      'and it may be richer than 12.6.',
  );

  return {
    status: 'ok',
    message: suggestions.size
      ? `${suggestions.size} WOT cell(s) have a target change from ${pulls.length} pull(s).`
      : 'No WOT target needs changing on this evidence.',
    suggestions,
    notes,
    skipped,
    starved,
  };
}

// --- dyno-validated timing sweep --------------------------------------------

export type SweepVerdict = 'gaining' | 'flat' | 'losing' | 'knock' | 'noTimingChange' | 'noData';

export interface SweepBand {
  rpm: number;
  baseTorque: number;
  testTorque: number;
  /** Test against baseline, percent. */
  gainPct: number;
  baseAdv: number;
  testAdv: number;
  deltaAdv: number;
  /** Knock counts in this band in the test pulls. */
  knock: number;
  verdict: SweepVerdict;
  note: string;
}

export interface SweepOptions {
  /** Width of each comparison band, rpm. */
  bandRpm: number;
  /** Torque gained per degree of advance below which the degree is not worth its knock risk. */
  minGainPerDegPct: number;
  /** Advance step suggested in bands that are still gaining. */
  stepDeg: number;
  /** Run-to-run noise to assume when there is only one baseline pull. */
  defaultNoisePct: number;
}

export const DEFAULT_SWEEP_OPTIONS: SweepOptions = {
  bandRpm: 500,
  minGainPerDegPct: 0.6,
  stepDeg: 1,
  defaultNoisePct: 1.5,
};

export interface SweepResult {
  status: 'ok' | 'blocked';
  message: string;
  notes: string[];
  bands: SweepBand[];
  /** Run-to-run repeatability, percent: a gain smaller than this is not a gain. */
  noisePct: number;
  recommendation: Recommendation;
}

const torqueAt = (p: DynoPull, rpm: number): number => {
  const pts = p.points;
  if (pts.length === 0 || rpm < pts[0].rpm || rpm > pts[pts.length - 1].rpm) return NaN;
  for (let i = 1; i < pts.length; i++) {
    if (rpm <= pts[i].rpm) {
      const a = pts[i - 1], b = pts[i];
      const f = b.rpm === a.rpm ? 0 : (rpm - a.rpm) / (b.rpm - a.rpm);
      return a.torqueNm + (b.torqueNm - a.torqueNm) * f;
    }
  }
  return NaN;
};

const meanFinite = (xs: number[]): number => {
  const f = xs.filter(Number.isFinite);
  return f.length ? f.reduce((a, b) => a + b, 0) / f.length : NaN;
};

/**
 * Compare baseline pulls with pulls on a changed tune, band by band, and say
 * whether the timing that changed was worth it.
 *
 * This is how timing for power is found properly: not by assuming the map can
 * take more, but by adding a degree and measuring torque. When a degree stops
 * adding torque the engine is at MBT (best torque) in that band, and anything
 * more is knock risk bought for nothing.
 */
export function compareTimingSweep(
  baseline: WotPull[],
  test: WotPull[],
  spark: TableData,
  options: SweepOptions = DEFAULT_SWEEP_OPTIONS,
): SweepResult {
  const fail = (message: string, notes: string[] = []): SweepResult => ({
    status: 'blocked', message, notes, bands: [], noisePct: NaN,
    recommendation: blocked(message, notes),
  });

  const baseDyno = baseline.map((p) => p.dyno).filter((d): d is DynoPull => !!d);
  const testDyno = test.map((p) => p.dyno).filter((d): d is DynoPull => !!d);
  if (baseline.length === 0 || test.length === 0) {
    return fail('Pick at least one baseline pull and one pull on the changed tune.');
  }
  if (baseDyno.length === 0 || testDyno.length === 0) {
    return fail(
      'The dyno could not read the selected pulls, so there is no torque to compare. Pulls need ' +
        'Speed in the log, one gear, and at least 1000 rpm of climb.',
    );
  }

  const notes: string[] = [];

  // Repeatability: two baseline pulls of the same tune should read the same.
  // Whatever they disagree by is the noise floor a gain has to clear.
  let noisePct = options.defaultNoisePct;
  if (baseDyno.length >= 2) {
    const spreads: number[] = [];
    const lo = Math.max(...baseDyno.map((d) => d.points[0].rpm));
    const hi = Math.min(...baseDyno.map((d) => d.points[d.points.length - 1].rpm));
    for (let rpm = lo; rpm <= hi; rpm += 100) {
      const ts = baseDyno.map((d) => torqueAt(d, rpm)).filter(Number.isFinite);
      if (ts.length >= 2) spreads.push(((Math.max(...ts) - Math.min(...ts)) / meanFinite(ts)) * 100);
    }
    if (spreads.length >= 3) noisePct = Math.max(0.5, median(spreads));
    notes.push(
      `Baseline pulls repeat to within ${noisePct.toFixed(1)}%, so only differences larger than ` +
        'that are treated as real.',
    );
  } else {
    notes.push(
      `Only one baseline pull, so run-to-run noise is assumed to be ${noisePct}%. Two or three ` +
        'baseline pulls let the noise be measured instead, and make small gains provable.',
    );
  }

  const gearOf = (ds: DynoPull[]) => median(ds.map((d) => d.rpmPerKmh));
  const gearDiff = Math.abs(gearOf(testDyno) / gearOf(baseDyno) - 1);
  if (gearDiff > 0.05) {
    notes.push(
      'Baseline and test pulls were in different gears. Wheel torque at engine rpm is comparable ' +
        'across gears in principle, but drag and drivetrain inertia differ — use the same gear.',
    );
  }
  const iatOf = (ps: WotPull[]) => meanFinite(ps.map((p) => p.iatC));
  const iatDiff = iatOf(test) - iatOf(baseline);
  if (Number.isFinite(iatDiff) && Math.abs(iatDiff) > 8) {
    notes.push(
      `Test pulls ran ${Math.abs(iatDiff).toFixed(0)} °C ${iatDiff > 0 ? 'hotter' : 'cooler'} at the ` +
        'intake. The dyno corrects power for that, but the ECU also changes timing with IAT.',
    );
  }

  const half = options.bandRpm / 2;
  const lo = Math.max(
    Math.min(...baseDyno.map((d) => d.points[0].rpm)),
    Math.min(...testDyno.map((d) => d.points[0].rpm)),
  );
  const hi = Math.min(
    Math.max(...baseDyno.map((d) => d.points[d.points.length - 1].rpm)),
    Math.max(...testDyno.map((d) => d.points[d.points.length - 1].rpm)),
  );
  if (!(hi - lo >= options.bandRpm)) {
    return fail('Baseline and test pulls do not cover a common rpm range.', notes);
  }

  const advIn = (ps: WotPull[], c: number) =>
    meanFinite(ps.flatMap((p) => p.samples.filter((s) => Math.abs(s.rpm - c) <= half).map((s) => s.timing)));
  const knockIn = (ps: WotPull[], c: number) =>
    ps.reduce((n, p) => n + p.samples.filter((s) => Math.abs(s.rpm - c) <= half).reduce((m, s) => m + s.knock, 0), 0);

  const bands: SweepBand[] = [];
  const start = Math.ceil(lo / options.bandRpm) * options.bandRpm;
  for (let c = start; c <= hi; c += options.bandRpm) {
    const baseTorque = meanFinite(baseDyno.map((d) => torqueAt(d, c)));
    const testTorque = meanFinite(testDyno.map((d) => torqueAt(d, c)));
    const baseAdv = advIn(baseline, c);
    const testAdv = advIn(test, c);
    const deltaAdv = testAdv - baseAdv;
    const knock = knockIn(test, c);
    const gainPct = (testTorque / baseTorque - 1) * 100;

    let verdict: SweepVerdict;
    let note: string;
    if (!Number.isFinite(gainPct)) {
      verdict = 'noData'; note = 'Not covered by both sets of pulls.';
    } else if (knock > 0) {
      verdict = 'knock';
      note = `${knock} knock count(s) on the changed tune. Whatever this band gained, it is not usable.`;
    } else if (!Number.isFinite(deltaAdv) || Math.abs(deltaAdv) < 0.5) {
      verdict = 'noTimingChange';
      note = `Timing ran the same (${Number.isFinite(deltaAdv) ? deltaAdv.toFixed(1) : '?'}°); ` +
        `a ${gainPct.toFixed(1)}% difference here came from something else.`;
    } else {
      // Effect of *more* advance, whichever way the test moved it.
      const effect = gainPct * Math.sign(deltaAdv);
      const perDeg = effect / Math.abs(deltaAdv);
      if (effect > noisePct && perDeg >= options.minGainPerDegPct) {
        verdict = 'gaining';
        note = `${perDeg.toFixed(1)}% torque per degree of advance — still below MBT. More is worth trying.`;
      } else if (effect < -noisePct) {
        verdict = 'losing';
        note = `More advance cost ${Math.abs(effect).toFixed(1)}% — past MBT (best torque). Take it back.`;
      } else {
        verdict = 'flat';
        note = `${Math.abs(deltaAdv).toFixed(1)}° moved torque by ${gainPct.toFixed(1)}%, inside the ` +
          `${noisePct.toFixed(1)}% noise. At or near MBT: extra advance here is knock risk for nothing.`;
      }
    }
    bands.push({ rpm: c, baseTorque, testTorque, gainPct, baseAdv, testAdv, deltaAdv, knock, verdict, note });
  }

  // Suggestions, applied to the map that is loaded — the one the test pulls ran on.
  const testCells = binWot(test, spark.x.values, spark.y.values);
  const suggestions = new Map<string, CellSuggestion>();
  let ceilingHits = 0;
  const bandFor = (rpm: number) => bands.find((b) => Math.abs(b.rpm - rpm) <= half + 1e-9);

  for (let r = 0; r < spark.ny; r++) {
    const band = bandFor(spark.y.values[r]);
    if (!band) continue;
    for (let c = 0; c < spark.nx; c++) {
      const cell = testCells[r][c];
      // Only the cells the pulls actually ran through.
      if (cell.weight < 0.5) continue;
      const current = spark.values[r][c];
      const load = spark.x.values[c];
      let delta = 0;
      let reason = '';
      switch (band.verdict) {
        case 'knock':
          delta = -2;
          reason = `knock in the ${band.rpm} rpm band on this tune — pulling 2°.`;
          break;
        case 'gaining':
          if (band.deltaAdv > 0) {
            delta = options.stepDeg;
            reason = `the last ${band.deltaAdv.toFixed(1)}° added ${band.gainPct.toFixed(1)}% torque at ` +
              `${band.rpm} rpm with no knock — trying ${options.stepDeg}° more.`;
          } else {
            delta = Math.round(-band.deltaAdv);
            reason = `retarding ${Math.abs(band.deltaAdv).toFixed(1)}° cost ${Math.abs(band.gainPct).toFixed(1)}% ` +
              'torque — putting it back.';
          }
          break;
        case 'losing':
          delta = band.deltaAdv > 0 ? -Math.max(1, Math.round(band.deltaAdv)) : 0;
          reason = `the added advance lost ${Math.abs(band.gainPct).toFixed(1)}% torque at ${band.rpm} rpm — past MBT, taking it back.`;
          break;
        case 'flat':
          if (band.deltaAdv > 0) {
            delta = -Math.max(1, Math.round(band.deltaAdv));
            reason = `${band.deltaAdv.toFixed(1)}° more made no measurable torque at ${band.rpm} rpm. ` +
              'At MBT: returning to the lower value keeps the knock margin for free.';
          }
          break;
        default:
          break;
      }
      if (delta === 0) continue;
      let target = current + delta;
      if (delta > 0) {
        const ceiling = advanceCeiling(load);
        if (target > ceiling) { target = Math.max(current, Math.floor(ceiling)); ceilingHits++; }
      }
      const value = clampAndQuantise(spark.scaling, target, spark.values);
      if (value === current) continue;
      suggestions.set(`${r},${c}`, {
        value,
        delta: value - current,
        confidence: band.verdict === 'knock' ? 0.9 : Math.min(1, cell.weight / 4),
        samples: Math.round(cell.weight),
        knock: band.knock,
        reason,
      });
    }
  }
  if (ceilingHits > 0) {
    notes.push(
      `${ceilingHits} cell(s) stopped at the safety ceiling. Beyond it, only go further with ` +
        'knock-free logs on your fuel and a known-good knock sensor.',
    );
  }

  const gaining = bands.filter((b) => b.verdict === 'gaining').length;
  const flat = bands.filter((b) => b.verdict === 'flat' || b.verdict === 'losing').length;
  const knocking = bands.filter((b) => b.verdict === 'knock').length;
  const totalBase = meanFinite(bands.map((b) => b.baseTorque));
  const totalTest = meanFinite(bands.map((b) => b.testTorque));
  const overall = (totalTest / totalBase - 1) * 100;

  const message =
    `Across ${bands.length} band(s) the changed tune averaged ${overall >= 0 ? '+' : ''}` +
    `${Number.isFinite(overall) ? overall.toFixed(1) : '?'}% torque. ` +
    `${gaining} band(s) still gaining from advance, ${flat} at or past MBT, ${knocking} knocking.`;

  return {
    status: 'ok',
    message,
    notes,
    bands,
    noisePct,
    recommendation: {
      status: 'ok',
      message: suggestions.size
        ? `${suggestions.size} spark cell(s) have a next step.`
        : 'No spark change follows from these pulls.',
      suggestions,
      notes,
      skipped: 0,
      starved: 0,
    },
  };
}

// --- WOT ignition timing ------------------------------------------------------

export interface WotTimingOptions {
  /** Knock counts per degree retarded. */
  knockPerDegree: number;
  /** Largest retard of one cell in one pass. */
  maxRetardDeg: number;
  /** Test step added to knock-free headroom cells. */
  advanceStepDeg: number;
  /** Do not advance where the mixture was leaner than this. */
  leanLimitAfr: number;
  minWeight: number;
  /**
   * Knock events the knock assistant judged phantom (sensor noise), keyed by
   * log name and time. Pulling timing for noise costs power and fixes nothing.
   */
  isPhantom?: (logName: string, t: number) => boolean;
}

export const DEFAULT_WOT_TIMING_OPTIONS: WotTimingOptions = {
  knockPerDegree: 3,
  maxRetardDeg: 4,
  advanceStepDeg: 1,
  leanLimitAfr: 13.2,
  minWeight: 1.0,
};

export interface WotTimingResult extends Recommendation {
  /** Keys of the suggestions that are knock retard, so they can be applied alone. */
  retardKeys: Set<string>;
  /** Median logged Octane during pulls, NaN when not logged. */
  octane: number;
}

/**
 * Spark map changes for the cells the WOT pulls ran through.
 *
 * Two kinds, and they are not equals. Retard where real knock was logged is a
 * correction, backed by evidence, and comes first. Advance in knock-free
 * headroom cells is a *test step*: it does not claim the degree makes power,
 * only that it is safe to try — the timing sweep then measures whether it did,
 * and gives it back if not.
 */
export function recommendWotTiming(
  pulls: WotPull[],
  spark: TableData,
  logs: LogFile[],
  options: WotTimingOptions = DEFAULT_WOT_TIMING_OPTIONS,
): WotTimingResult {
  const empty = { retardKeys: new Set<string>(), octane: NaN };
  if (pulls.length === 0) return { ...blocked('No WOT pulls found.'), ...empty };
  if (spark.def.dims !== '3D') return { ...blocked(`${spark.def.name} is not a 3D spark map.`), ...empty };

  // Drop phantom knock before binning, so noise neither retards a cell nor
  // blocks its neighbours from advancing.
  let phantomDropped = 0;
  const cleaned = pulls.map((p) => ({
    ...p,
    samples: p.samples.map((s) => {
      if (s.knock > 0 && options.isPhantom?.(p.logName, s.t)) {
        phantomDropped += s.knock;
        return { ...s, knock: 0 };
      }
      return s;
    }),
  }));

  const cells = binWot(cleaned, spark.x.values, spark.y.values);
  const knockNear = (r: number, c: number) => {
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) if ((cells[r + dr]?.[c + dc]?.knock ?? 0) > 0) return true;
    }
    return false;
  };

  const suggestions = new Map<string, CellSuggestion>();
  const retardKeys = new Set<string>();
  let starved = 0, skipped = 0, pulling = 0, lean = 0, nearKnock = 0, ceilingHits = 0;

  for (let r = 0; r < spark.ny; r++) {
    for (let c = 0; c < spark.nx; c++) {
      const cell = cells[r][c];
      if (cell.weight <= 0) continue;
      const current = spark.values[r][c];
      const load = spark.x.values[c];
      const key = `${r},${c}`;

      if (cell.knock > 0) {
        // Knock needs no sample count: one real event is reason enough.
        const deg = Math.min(options.maxRetardDeg, Math.max(1, Math.ceil(cell.knock / options.knockPerDegree)));
        const value = clampAndQuantise(spark.scaling, current - deg, spark.values);
        if (value === current) continue;
        suggestions.set(key, {
          value, delta: value - current, confidence: 0.9,
          samples: Math.round(cell.weight), knock: cell.knock,
          reason: `${cell.knock} knock count(s) during full-throttle pulls here — pulling ${deg}°. ` +
            'Re-log and confirm it is gone before advancing anything nearby.',
        });
        retardKeys.add(key);
        continue;
      }

      if (cell.weight < options.minWeight) { starved++; continue; }
      if (knockNear(r, c)) { nearKnock++; continue; }
      if (Number.isFinite(cell.afr) && cell.afr > options.leanLimitAfr) { lean++; continue; }
      // The ECU already runs less than the map here; more map timing would be
      // taken away by the same correction.
      if (Number.isFinite(cell.timing) && current - cell.timing > 2.5) { pulling++; continue; }

      const ceiling = advanceCeiling(load);
      const target = Math.min(current + options.advanceStepDeg, Math.floor(ceiling));
      if (target <= current) { ceilingHits++; continue; }
      const value = clampAndQuantise(spark.scaling, target, spark.values);
      if (value === current) { skipped++; continue; }
      suggestions.set(key, {
        value, delta: value - current, confidence: Math.min(1, cell.weight / 4),
        samples: Math.round(cell.weight), knock: 0,
        reason: `knock-free across ${cell.weight.toFixed(1)} samples' worth of pulls, AFR ` +
          `${Number.isFinite(cell.afr) ? cell.afr.toFixed(1) : 'not logged'}, ${(ceiling - current).toFixed(0)}° ` +
          `below the safety ceiling — test step of +${value - current}°. Confirm on the dyno (timing ` +
          'sweep): keep it only if torque went up.',
      });
    }
  }

  // Octane learning decides how much of this map the ECU actually uses.
  const octaneVals = logs.flatMap((log) => {
    const ch = log.byName.get('Octane');
    if (!ch || ch.n === 0) return [];
    return pulls.filter((p) => p.logId === log.id).flatMap((p) =>
      p.samples.map((s) => valueAtTime(ch.values, log.time, s.t)).filter(Number.isFinite),
    );
  });
  const octane = octaneVals.length ? median(octaneVals) : NaN;

  const notes: string[] = [];
  if (retardKeys.size > 0) {
    notes.push(
      `${retardKeys.size} cell(s) knocked and are retarded. Apply those first ("knock retard only"), ` +
        'flash and re-log. Advancing anything while the engine is knocking risks the engine for ' +
        'power you cannot keep.',
    );
  }
  if (phantomDropped > 0) {
    notes.push(
      `${phantomDropped} knock count(s) were judged phantom by the knock assistant (sensor noise, ` +
        'not combustion) and ignored here. Fix those in the knock-sensitivity tables, not with timing.',
    );
  }
  if (nearKnock > 0) {
    notes.push(`${nearKnock} cell(s) next to a knocking cell were not advanced: the ECU blends neighbouring cells.`);
  }
  if (pulling > 0) {
    notes.push(
      `${pulling} cell(s) ran more than 2.5° under the map, so the ECU is already taking timing away ` +
        '(knock control, octane learning, IAT or cam corrections). Adding map timing there would be ' +
        'removed again — find the cause first.',
    );
  }
  if (lean > 0) notes.push(`${lean} cell(s) were leaner than ${options.leanLimitAfr} AFR and were not advanced: fix fuelling first.`);
  if (ceilingHits > 0) notes.push(`${ceilingHits} cell(s) are already at the safety ceiling.`);
  if (starved > 0) notes.push(`${starved} cell(s) were touched by a pull but not enough to judge.`);
  if (!Number.isFinite(octane)) {
    notes.push(
      'Octane is not logged (or is empty). These suggestions are for the High Octane map, which ' +
        'the ECU runs in full only while its octane learning is at 100% — knock pulls it toward ' +
        'the Low Octane map. Log Octane to confirm the pulls really ran on the high map.',
    );
  } else if (octane < 95) {
    notes.push(
      `Octane learning sat at ${octane.toFixed(0)}% during pulls, so the timing the ECU ran was ` +
        'partly from the Low Octane map, not only the High Octane map these suggestions edit. Fix ' +
        'the knock and let octane return to 100% before trusting the comparison.',
    );
  }

  const advances = suggestions.size - retardKeys.size;
  return {
    status: 'ok',
    message: suggestions.size
      ? `${retardKeys.size} cell(s) to retard for knock, ${advances} knock-free cell(s) with a +` +
        `${options.advanceStepDeg}° test step.`
      : 'No timing change follows from these pulls.',
    suggestions,
    notes,
    skipped,
    starved,
    retardKeys,
    octane,
  };
}
