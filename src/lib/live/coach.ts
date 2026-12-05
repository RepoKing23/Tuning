import { isPlausible } from '../log/channelMeta';
import type { LiveSample } from './types';

/**
 * The pull coach: watches live data and says when to go, when to lift, and
 * whether the pull was any good.
 *
 * Road pulls are only useful if they are repeatable — same start rpm, same
 * gear, same temperatures, steady full throttle — and a driver cannot watch a
 * laptop to check any of that. So the coach checks it and speaks, and the
 * driver only has to listen.
 *
 * It never asks for more speed than the pull needs: the lift point is the
 * driver's own setting, and short pulls are as useful to the analysis as long
 * ones, since everything downstream works in rpm bands.
 */

export interface CoachSettings {
  /** Settle here before the pull. */
  startRpm: number;
  /** Say "lift" here. */
  liftRpm: number;
  /** Throttle at or above this is full throttle. Many drive-by-wire cars top out near 80%. */
  wotTps: number;
  /** Engine must be at least this warm. */
  minCoolantC: number;
  /** Intake air above this is heat-soaked; wait. */
  maxIatC: number;
  /** Seconds to wait after a pull so the next one starts from the same temperatures. */
  cooldownS: number;
  /** Wideband leaner than this at full throttle sounds the lean alarm. */
  leanAfr: number;
  /** How long rpm must sit in the start window before "go". */
  settleS: number;
}

export const DEFAULT_COACH_SETTINGS: CoachSettings = {
  startRpm: 2500,
  liftRpm: 5500,
  wotTps: 72,
  minCoolantC: 80,
  maxIatC: 45,
  cooldownS: 45,
  leanAfr: 13.5,
  settleS: 1.5,
};

export type CoachPhase = 'notReady' | 'ready' | 'settling' | 'go' | 'pulling' | 'lift' | 'cooldown';

export type CheckState = 'ok' | 'wait' | 'unknown';

export interface Check {
  id: string;
  label: string;
  state: CheckState;
  detail: string;
}

export type PullVerdict = 'good' | 'short' | 'knock' | 'lean' | 'gearChange' | 'throttle';

export interface CoachedPull {
  index: number;
  startT: number;
  endT: number;
  rpmStart: number;
  rpmEnd: number;
  knock: number;
  afrMax: number;
  verdict: PullVerdict;
  /** What to tell the driver about it. */
  summary: string;
}

export interface CoachEvent {
  t: number;
  /** 'alarm' interrupts whatever is being said; 'say' queues. */
  kind: 'say' | 'alarm';
  text: string;
}

export interface CoachState {
  phase: CoachPhase;
  headline: string;
  detail: string;
  checks: Check[];
  pulls: CoachedPull[];
}

const SHORT_SPAN_RPM = 800;
const GEAR_SPREAD = 0.08;

export class PullCoach {
  private phase: CoachPhase = 'notReady';
  private settleSince = NaN;
  private goSince = NaN;
  private cooldownUntil = -Infinity;
  private pull: LiveSample[] = [];
  private pullKnock = 0;
  private leanRun = 0;
  private alarmed = { knock: false, lean: false };
  private prevKnock = NaN;
  private lastChecks: Check[] = [];
  private pulls: CoachedPull[] = [];
  private lastT = 0;

  constructor(private settings: CoachSettings = DEFAULT_COACH_SETTINGS) {}

  update(settings: CoachSettings): void { this.settings = settings; }

  reset(): void {
    this.phase = 'notReady';
    this.settleSince = NaN;
    this.goSince = NaN;
    this.cooldownUntil = -Infinity;
    this.pull = [];
    this.pulls = [];
    this.prevKnock = NaN;
  }

  /** Feed one sample; returns what should be said now. */
  push(s: LiveSample): CoachEvent[] {
    const out: CoachEvent[] = [];
    const say = (text: string) => out.push({ t: s.t, kind: 'say', text });
    const alarm = (text: string) => out.push({ t: s.t, kind: 'alarm', text });
    const v = s.values;
    const cfg = this.settings;
    this.lastT = s.t;

    const rpm = v.RPM;
    const tps = v.TPS;
    const knockNow = v.KnockSum;
    const knockDelta = Number.isFinite(knockNow) && Number.isFinite(this.prevKnock) && knockNow > this.prevKnock
      ? knockNow - this.prevKnock : 0;
    if (Number.isFinite(knockNow)) this.prevKnock = knockNow;

    this.lastChecks = this.checks(s);
    // The cooldown timer is shown as a check but is handled by its own phase.
    const blocking = this.lastChecks.filter((c) => c.state === 'wait' && c.id !== 'cool');

    switch (this.phase) {
      case 'notReady':
      case 'ready': {
        if (blocking.length) {
          if (this.phase === 'ready') say(`Wait. ${blocking[0].detail}`);
          this.phase = 'notReady';
          break;
        }
        if (this.phase === 'notReady') {
          this.phase = 'ready';
          say(`Ready. Settle at ${cfg.startRpm} rpm in your test gear.`);
        }
        if (Number.isFinite(rpm) && Math.abs(rpm - cfg.startRpm) <= 300 && !(tps >= cfg.wotTps)) {
          this.phase = 'settling';
          this.settleSince = s.t;
        }
        break;
      }
      case 'settling': {
        if (blocking.length) { this.phase = 'notReady'; break; }
        if (!(Number.isFinite(rpm) && Math.abs(rpm - cfg.startRpm) <= 300)) { this.phase = 'ready'; break; }
        if (s.t - this.settleSince >= cfg.settleS) {
          this.phase = 'go';
          this.goSince = s.t;
          say('Full throttle now.');
        }
        break;
      }
      case 'go': {
        if (tps >= cfg.wotTps) {
          this.beginPull(s);
        } else if (s.t - this.goSince > 4) {
          this.phase = 'ready';
          say('Missed it. Settle again.');
        }
        break;
      }
      case 'pulling':
      case 'lift': {
        this.pull.push(s);
        this.pullKnock += knockDelta;
        if (knockDelta > 0 && !this.alarmed.knock) {
          this.alarmed.knock = true;
          alarm('Knock. Lift.');
        }
        const afr = v.WideBandAF;
        if (isPlausible('WideBandAF', afr) && afr > cfg.leanAfr) this.leanRun++;
        else this.leanRun = 0;
        if (this.leanRun >= 2 && !this.alarmed.lean) {
          this.alarmed.lean = true;
          alarm('Lean. Lift.');
        }
        if (this.phase === 'pulling' && rpm >= cfg.liftRpm) {
          this.phase = 'lift';
          say('Lift.');
        }
        if (!(tps >= cfg.wotTps - 10)) {
          const done = this.finishPull();
          say(done.summary);
          this.phase = 'cooldown';
          this.cooldownUntil = s.t + cfg.cooldownS;
        }
        break;
      }
      case 'cooldown': {
        if (s.t >= this.cooldownUntil) {
          this.phase = blocking.length ? 'notReady' : 'ready';
          say(blocking.length ? `Wait. ${blocking[0].detail}` : `Ready for pull ${this.pulls.length + 1}. Settle at ${cfg.startRpm}.`);
        }
        break;
      }
    }
    return out;
  }

  private beginPull(s: LiveSample) {
    this.phase = 'pulling';
    this.pull = [s];
    this.pullKnock = 0;
    this.leanRun = 0;
    this.alarmed = { knock: false, lean: false };
  }

  private finishPull(): CoachedPull {
    const cfg = this.settings;
    const p = this.pull.filter((s) => s.values.TPS >= cfg.wotTps);
    const samples = p.length ? p : this.pull;
    const rpms = samples.map((s) => s.values.RPM).filter(Number.isFinite);
    const rpmStart = rpms[0] ?? NaN;
    const rpmEnd = rpms.length ? Math.max(...rpms) : NaN;
    const afrs = samples.map((s) => s.values.WideBandAF).filter((a) => isPlausible('WideBandAF', a));
    const afrMax = afrs.length ? Math.max(...afrs) : NaN;

    // One gear: rpm per km/h stays put. A shift or clutch slip moves it.
    const ratios = samples
      .filter((s) => s.values.Speed >= 20 && Number.isFinite(s.values.RPM))
      .map((s) => s.values.RPM / s.values.Speed);
    let gearChange = false;
    if (ratios.length >= 3) {
      const sorted = [...ratios].sort((a, b) => a - b);
      const mid = sorted[sorted.length >> 1];
      gearChange = ratios.some((r) => Math.abs(r / mid - 1) > GEAR_SPREAD);
    }
    // Throttle has to be held, not fanned.
    const dipped = this.pull.slice(0, this.pull.indexOf(samples[samples.length - 1]) + 1)
      .some((s) => s.values.TPS < cfg.wotTps - 10);

    const index = this.pulls.length + 1;
    let verdict: PullVerdict = 'good';
    let summary: string;
    if (this.pullKnock > 0) {
      verdict = 'knock';
      summary = `Pull ${index}: knock, ${this.pullKnock} counts. Do not repeat until timing comes out.`;
    } else if (this.alarmed.lean) {
      verdict = 'lean';
      summary = `Pull ${index}: lean at full throttle. Fix fuelling before the next pull.`;
    } else if (gearChange) {
      verdict = 'gearChange';
      summary = `Pull ${index}: gear or clutch slip changed during the pull. Not usable — stay in one gear.`;
    } else if (dipped) {
      verdict = 'throttle';
      summary = `Pull ${index}: throttle was not held. Redo it with the pedal flat.`;
    } else if (!(rpmEnd - rpmStart >= SHORT_SPAN_RPM)) {
      verdict = 'short';
      summary = `Pull ${index}: too short to use. Hold it at least ${SHORT_SPAN_RPM} rpm.`;
    } else {
      summary = `Pull ${index} good, ${Math.round(rpmStart / 100) * 100} to ${Math.round(rpmEnd / 100) * 100}. Cooling down.`;
    }

    const done: CoachedPull = {
      index,
      startT: this.pull[0]?.t ?? NaN,
      endT: samples[samples.length - 1]?.t ?? NaN,
      rpmStart, rpmEnd, knock: this.pullKnock, afrMax, verdict, summary,
    };
    this.pulls.push(done);
    this.pull = [];
    return done;
  }

  private checks(s: LiveSample): Check[] {
    const v = s.values;
    const cfg = this.settings;
    const out: Check[] = [];

    const ect = v.Cooltemp;
    out.push(
      !('Cooltemp' in v) || !isPlausible('Cooltemp', ect)
        ? { id: 'ect', label: 'Coolant', state: 'unknown', detail: 'Coolant temperature not reading.' }
        : ect < cfg.minCoolantC
          ? { id: 'ect', label: 'Coolant', state: 'wait', detail: `Engine warming up, ${ect.toFixed(0)} degrees.` }
          : { id: 'ect', label: 'Coolant', state: 'ok', detail: `${ect.toFixed(0)} °C` },
    );

    const iat = v.IAT;
    out.push(
      !('IAT' in v) || !isPlausible('IAT', iat)
        ? { id: 'iat', label: 'Intake air', state: 'unknown', detail: 'IAT not reading (−40 means no sensor signal).' }
        : iat > cfg.maxIatC
          ? { id: 'iat', label: 'Intake air', state: 'wait', detail: `Intake air heat-soaked at ${iat.toFixed(0)} degrees. Cruise to cool it.` }
          : { id: 'iat', label: 'Intake air', state: 'ok', detail: `${iat.toFixed(0)} °C` },
    );

    const afr = v.WideBandAF;
    out.push(
      !('WideBandAF' in v)
        ? { id: 'wb', label: 'Wideband', state: 'unknown', detail: 'No wideband connected — no lean alarm.' }
        : !isPlausible('WideBandAF', afr)
          ? { id: 'wb', label: 'Wideband', state: 'wait', detail: 'Wideband not reading yet.' }
          : { id: 'wb', label: 'Wideband', state: 'ok', detail: `${afr.toFixed(1)} AFR` },
    );

    const ks = v.KnockSum;
    out.push(
      !('KnockSum' in v) || !Number.isFinite(ks)
        ? { id: 'knock', label: 'Knock', state: 'unknown', detail: 'KnockSum not logged — no knock alarm.' }
        : ks > 0 && this.phase !== 'pulling' && this.phase !== 'lift'
          ? { id: 'knock', label: 'Knock', state: 'wait', detail: `Knock sum still ${ks.toFixed(0)}. Wait for it to clear.` }
          : { id: 'knock', label: 'Knock', state: 'ok', detail: `${Number.isFinite(ks) ? ks.toFixed(0) : 0}` },
    );

    if (this.phase === 'cooldown') {
      const left = Math.max(0, this.cooldownUntil - s.t);
      out.push({ id: 'cool', label: 'Cooldown', state: 'wait', detail: `${left.toFixed(0)} s left.` });
    }
    return out;
  }

  get state(): CoachState {
    const cfg = this.settings;
    const headline: Record<CoachPhase, string> = {
      notReady: 'Wait',
      ready: `Settle at ${cfg.startRpm} rpm`,
      settling: 'Hold it…',
      go: 'FULL THROTTLE',
      pulling: 'Pulling…',
      lift: 'LIFT',
      cooldown: 'Cooling down',
    };
    const wait = this.lastChecks.find((c) => c.state === 'wait');
    const last = this.pulls[this.pulls.length - 1];
    const detail =
      this.phase === 'notReady' ? wait?.detail ?? 'Checking…'
      : this.phase === 'cooldown' ? `${last?.summary ?? ''} ${wait?.detail ?? ''}`.trim()
      : this.phase === 'pulling' ? `Lift at ${cfg.liftRpm} rpm.`
      : this.phase === 'ready' ? 'Choose your test gear. The coach says when to go.'
      : '';
    return { phase: this.phase, headline: headline[this.phase], detail, checks: this.lastChecks, pulls: [...this.pulls] };
  }

  get time(): number { return this.lastT; }
}
