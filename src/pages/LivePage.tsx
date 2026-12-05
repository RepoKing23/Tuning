import { useEffect, useMemo, useRef, useState } from 'react';
import { activeLogs, useProject } from '../state/project';
import { readTable } from '../lib/rom/readTable';
import { FileBar } from '../components/FileBar';
import { OpportunityGrid } from '../components/power/OpportunityGrid';
import { assessChannels } from '../lib/log/channelHealth';
import { isPlausible } from '../lib/log/channelMeta';
import { DEFAULT_COACH_SETTINGS, PullCoach } from '../lib/live/coach';
import type { CoachSettings, CoachState, PullVerdict } from '../lib/live/coach';
import { LiveRecorder } from '../lib/live/recorder';
import { HELPER_URL, HelperSource, ReplaySource } from '../lib/live/sources';
import type { LiveSample, LiveSource, LiveStatus } from '../lib/live/types';
import { Voice } from '../lib/live/voice';
import { extractWotPulls, powerOpportunities } from '../lib/tune/wot';
import type { OpportunityMap } from '../lib/tune/wot';
import type { TableData } from '../lib/rom/readTable';

const SETTINGS_KEY = '4b11-tuner.coach';
const SPARK_MAP = 'High Octane Spark Map';

function loadSettings(): CoachSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    return raw ? { ...DEFAULT_COACH_SETTINGS, ...JSON.parse(raw) } : DEFAULT_COACH_SETTINGS;
  } catch {
    return DEFAULT_COACH_SETTINGS;
  }
}

const PHASE_STYLE: Record<CoachState['phase'], { bg: string; fg: string }> = {
  notReady: { bg: '#3a2f1a', fg: '#e8b04b' },
  ready: { bg: '#1d2a3a', fg: '#7fb8f0' },
  settling: { bg: '#1d2a3a', fg: '#7fb8f0' },
  go: { bg: '#164d2e', fg: '#7dd3a8' },
  pulling: { bg: '#164d2e', fg: '#7dd3a8' },
  lift: { bg: '#5a1f1f', fg: '#f08080' },
  cooldown: { bg: '#252a33', fg: '#b8bcc6' },
};

const VERDICT: Record<PullVerdict, { cls: string; label: string }> = {
  good: { cls: 'ok', label: 'good' },
  short: { cls: 'suspect', label: 'too short' },
  knock: { cls: 'dead', label: 'knock' },
  lean: { cls: 'dead', label: 'lean' },
  gearChange: { cls: 'suspect', label: 'gear change' },
  throttle: { cls: 'suspect', label: 'throttle lifted' },
};

const SETTING_FIELDS: { key: keyof CoachSettings; label: string; unit: string; step: number; hint: string }[] = [
  { key: 'startRpm', label: 'Start at', unit: 'rpm', step: 100, hint: 'Settle here before each pull.' },
  { key: 'liftRpm', label: 'Lift at', unit: 'rpm', step: 100, hint: 'Your choice. Short pulls are fine — the analysis works in rpm bands.' },
  { key: 'wotTps', label: 'Full throttle from', unit: '%', step: 1, hint: 'Your logs top out near 80%, so 72 counts as flat.' },
  { key: 'cooldownS', label: 'Cooldown', unit: 's', step: 5, hint: 'So every pull starts from the same temperatures.' },
  { key: 'minCoolantC', label: 'Coolant at least', unit: '°C', step: 1, hint: '' },
  { key: 'maxIatC', label: 'Intake air below', unit: '°C', step: 1, hint: '' },
  { key: 'leanAfr', label: 'Lean alarm above', unit: 'AFR', step: 0.1, hint: 'At full throttle.' },
];

const READOUTS: { name: string; label: string; digits: number; unit: string }[] = [
  { name: 'RPM', label: 'RPM', digits: 0, unit: '' },
  { name: 'TPS', label: 'Throttle', digits: 0, unit: '%' },
  { name: 'WideBandAF', label: 'AFR', digits: 2, unit: '' },
  { name: 'Target_AFR', label: 'Target', digits: 2, unit: '' },
  { name: 'TimingAdv', label: 'Timing', digits: 0, unit: '°' },
  { name: 'KnockSum', label: 'Knock', digits: 0, unit: '' },
  { name: 'Load', label: 'Load', digits: 0, unit: 'Ev%' },
  { name: 'Speed', label: 'Speed', digits: 0, unit: 'km/h' },
  { name: 'Cooltemp', label: 'Coolant', digits: 0, unit: '°C' },
  { name: 'IAT', label: 'Intake', digits: 0, unit: '°C' },
];

/**
 * Live session: data straight off the car, a coach that says when to go and
 * when to lift, and alarms for knock and lean — all spoken, so the driver never
 * needs to read the screen.
 */
export function LivePage() {
  const project = useProject();
  const logs = activeLogs(project);

  const [mode, setMode] = useState<'helper' | 'replay'>('helper');
  const [url, setUrl] = useState(HELPER_URL);
  const [replayId, setReplayId] = useState<string>('');
  const [replaySpeed, setReplaySpeed] = useState(1);
  const [settings, setSettings] = useState<CoachSettings>(loadSettings);
  const [status, setStatus] = useState<LiveStatus>({ state: 'idle' });
  const [voiceOn, setVoiceOn] = useState(true);
  const [, setTick] = useState(0);
  const [coverage, setCoverage] = useState<OpportunityMap | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  const source = useRef<LiveSource | null>(null);
  const coach = useRef(new PullCoach(settings));
  const recorder = useRef(new LiveRecorder());
  const voice = useRef(new Voice());
  const latest = useRef<LiveSample | null>(null);

  const def = project.definition?.definition ?? null;
  const rom = project.rom?.bytes ?? null;
  const spark: TableData | null = useMemo(() => {
    if (!def || !rom || project.identity?.matches !== true) return null;
    const t = def.tables.find((x) => x.name === SPARK_MAP);
    return t ? readTable(rom, def, t) : null;
  }, [def, rom, project.identity]);

  useEffect(() => {
    coach.current.update(settings);
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* ignore */ }
  }, [settings]);
  useEffect(() => { voice.current.enabled = voiceOn; }, [voiceOn]);

  // Repaint a few times a second rather than on every sample.
  useEffect(() => {
    const id = setInterval(() => setTick((n) => n + 1), 150);
    return () => clearInterval(id);
  }, []);

  // WOT coverage from the session so far, on the High Octane map.
  useEffect(() => {
    if (!spark) return;
    const id = setInterval(() => {
      const log = recorder.current.snapshot('live session');
      if (!log) return;
      const pulls = extractWotPulls(
        [{ log, health: assessChannels(log) }],
        { wbLagSeconds: 0.25, minThrottle: settings.wotTps, minRpmSpan: 500, minSeconds: 0.8 },
      ).pulls;
      setCoverage(powerOpportunities(pulls, spark));
    }, 2000);
    return () => clearInterval(id);
  }, [spark, settings.wotTps]);

  useEffect(() => () => source.current?.stop(), []);

  const connect = () => {
    voice.current.unlock();
    source.current?.stop();
    coach.current.reset();
    recorder.current.clear();
    setCoverage(null);
    setSaved(null);
    let src: LiveSource;
    if (mode === 'replay') {
      const l = logs.find((x) => x.log.id === replayId) ?? logs[0];
      if (!l) { setStatus({ state: 'error', message: 'Load a log in the Files panel to replay it.' }); return; }
      src = new ReplaySource(l.log, replaySpeed);
    } else {
      src = new HelperSource(url);
    }
    source.current = src;
    src.start(
      (s) => {
        latest.current = s;
        recorder.current.add(s);
        voice.current.play(coach.current.push(s));
      },
      setStatus,
    );
  };

  const disconnect = () => {
    source.current?.stop();
    source.current = null;
    setStatus({ state: 'idle' });
  };

  const save = async () => {
    const stamp = new Date().toISOString().replace(/[:T]/g, '.').slice(0, 19);
    const name = `live-${stamp}.csv`;
    const file = new File([recorder.current.toCsv()], name, { type: 'text/csv' });
    await project.loadFiles([file]);
    setSaved(name);
  };

  const state = coach.current.state;
  const phase = PHASE_STYLE[state.phase];
  const s = latest.current;
  const connected = status.state === 'live' || status.state === 'connecting';
  const covered = coverage ? coverage.grid.flat().filter((o) => o.kind !== 'unlogged').length : 0;

  return (
    <div className="main">
      <aside className="sidebar wide">
        <FileBar />
        <div className="panel">
          <h2>Live source</h2>
          <div className="row" style={{ marginBottom: 8 }}>
            <button className={mode === 'helper' ? 'primary' : ''} onClick={() => setMode('helper')} disabled={connected}>
              Car (Tactrix)
            </button>
            <button className={mode === 'replay' ? 'primary' : ''} onClick={() => setMode('replay')} disabled={connected}>
              Replay a log
            </button>
          </div>
          {mode === 'helper' ? (
            <>
              <label className="small">
                Helper address
                <input type="text" value={url} onChange={(e) => setUrl(e.target.value)} disabled={connected}
                  style={{ width: '100%', marginTop: 4 }} />
              </label>
              <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>
                Start <code>tuner_link.py run</code> on this laptop first (see helper/README.md), and
                close EvoScan — only one program can hold the cable.
              </div>
            </>
          ) : (
            <>
              <label className="small">
                Log
                <select value={replayId} onChange={(e) => setReplayId(e.target.value)} disabled={connected}
                  style={{ width: '100%', marginTop: 4 }}>
                  {logs.map((l) => <option key={l.log.id} value={l.log.id}>{l.log.name}</option>)}
                </select>
              </label>
              <label className="small" style={{ display: 'block', marginTop: 6 }}>
                Speed: {replaySpeed}×
                <input type="range" min={1} max={8} step={1} value={replaySpeed} disabled={connected}
                  onChange={(e) => setReplaySpeed(Number(e.target.value))} style={{ width: '100%' }} />
              </label>
              <div className="muted" style={{ fontSize: 11 }}>
                Plays a recorded log as if it were coming off the car, to try the coach at your desk.
              </div>
            </>
          )}
          <div className="row" style={{ marginTop: 10 }}>
            {connected
              ? <button onClick={disconnect}>Disconnect</button>
              : <button className="primary" onClick={connect}>Connect</button>}
            <label className="row small" style={{ gap: 5 }}>
              <input type="checkbox" checked={voiceOn} onChange={(e) => setVoiceOn(e.target.checked)} />
              Voice
            </label>
            <button onClick={() => { voice.current.unlock(); voice.current.play([{ t: 0, kind: 'say', text: 'Voice check. Full throttle now.' }]); }}>
              Test voice
            </button>
          </div>
        </div>

        <div className="panel">
          <h2>Coach</h2>
          {SETTING_FIELDS.map((f) => (
            <label className="small" key={f.key} style={{ display: 'block', marginBottom: 6 }}>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <span>{f.label}</span>
                <span className="row" style={{ gap: 4 }}>
                  <input type="number" step={f.step} value={settings[f.key]}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (Number.isFinite(v)) setSettings({ ...settings, [f.key]: v });
                    }}
                    style={{ width: 80, textAlign: 'right' }} />
                  <span className="muted" style={{ width: 34 }}>{f.unit}</span>
                </span>
              </div>
              {f.hint && <div className="muted" style={{ fontSize: 11 }}>{f.hint}</div>}
            </label>
          ))}
          <button className="small" onClick={() => setSettings(DEFAULT_COACH_SETTINGS)}>Reset</button>
        </div>
      </aside>

      <main className="content">
        <div className={`notice ${status.state === 'error' ? 'bad' : status.state === 'live' ? 'good' : 'info'}`}>
          <strong>
            {status.state === 'idle' ? 'Not connected'
              : status.state === 'connecting' ? 'Connecting'
              : status.state === 'live' ? 'Live'
              : status.state === 'ended' ? 'Ended' : 'Connection problem'}
          </strong>
          {status.state === 'idle'
            ? 'Choose a source and press Connect. Keep your eyes on the road: everything the coach shows, it also says.'
            : status.message}
          {status.state === 'live' && status.channels.length > 0 && (
            <div className="muted small" style={{ marginTop: 4 }}>Channels: {status.channels.join(', ')}</div>
          )}
        </div>

        <div className="notice warn">
          <strong>Safety</strong>
          Do pulls only where it is legal and safe, ideally a closed road, strip or dyno. The lift
          point is yours to set; the coach never asks for more. Have a passenger handle the laptop.
        </div>

        <div className="panel" style={{ background: phase.bg, textAlign: 'center', padding: '22px 12px' }}>
          <div style={{ fontSize: 44, fontWeight: 800, color: phase.fg, letterSpacing: 1 }}>{state.headline}</div>
          <div style={{ fontSize: 16, marginTop: 6 }}>{state.detail}</div>
          <div className="row" style={{ justifyContent: 'center', gap: 8, marginTop: 12 }}>
            {state.checks.map((c) => (
              <span key={c.id} className={`badge ${c.state === 'ok' ? 'ok' : c.state === 'wait' ? 'dead' : 'suspect'}`} title={c.detail}>
                {c.label}: {c.state === 'ok' ? c.detail : c.state === 'wait' ? 'wait' : 'no data'}
              </span>
            ))}
          </div>
        </div>

        <div className="stat-row" style={{ flexWrap: 'wrap' }}>
          {READOUTS.map((r) => {
            const v = s?.values[r.name];
            const ok = v !== undefined && Number.isFinite(v) && isPlausible(r.name, v);
            const alarm = (r.name === 'KnockSum' && ok && v! > 0) ||
              (r.name === 'WideBandAF' && ok && v! > settings.leanAfr && (s?.values.TPS ?? 0) >= settings.wotTps);
            return (
              <div className="stat" key={r.name} style={{ minWidth: 120 }}>
                <div className="muted small">{r.label}</div>
                <div className="stat-value" style={{ color: alarm ? '#f08080' : undefined }}>
                  {ok ? v!.toFixed(r.digits) : '—'}
                  <span className="muted small"> {r.unit}</span>
                </div>
              </div>
            );
          })}
        </div>

        <div className="panel">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <h2 style={{ margin: 0 }}>This session</h2>
            <div className="row">
              <span className="muted small">
                {recorder.current.length.toLocaleString()} samples · {recorder.current.duration.toFixed(0)} s
              </span>
              <button onClick={save} disabled={recorder.current.length < 10}>Save as log</button>
            </div>
          </div>
          {saved && (
            <div className="muted small" style={{ marginTop: 6 }}>
              Saved as <strong>{saved}</strong> in the Files panel. Use it in the Power tab: mark these
              pulls as Baseline or Test there.
            </div>
          )}
          {state.pulls.length === 0 ? (
            <div className="muted small" style={{ marginTop: 8 }}>No pulls yet.</div>
          ) : (
            <div className="grid-scroll" style={{ marginTop: 8 }}>
              <table className="tune events">
                <thead>
                  <tr>
                    <th>Pull</th><th>Time</th><th>RPM</th><th>Knock</th><th>Max AFR</th><th>Result</th>
                    <th style={{ textAlign: 'left' }}>Coach</th>
                  </tr>
                </thead>
                <tbody>
                  {state.pulls.map((p) => (
                    <tr key={p.index}>
                      <td>{p.index}</td>
                      <td>{p.startT.toFixed(0)}–{p.endT.toFixed(0)}s</td>
                      <td>{p.rpmStart.toFixed(0)}–{p.rpmEnd.toFixed(0)}</td>
                      <td>{p.knock}</td>
                      <td>{Number.isFinite(p.afrMax) ? p.afrMax.toFixed(1) : '—'}</td>
                      <td><span className={`badge ${VERDICT[p.verdict].cls}`}>{VERDICT[p.verdict].label}</span></td>
                      <td style={{ textAlign: 'left', whiteSpace: 'normal', color: 'var(--text)', fontWeight: 400 }}>{p.summary}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="panel">
          <h2>Full-throttle coverage · {SPARK_MAP}</h2>
          {!spark ? (
            <div className="muted small">Load your ROM and definition to see which map cells this session has covered.</div>
          ) : !coverage || covered === 0 ? (
            <div className="muted small">No full-throttle cells covered yet. Updates every two seconds.</div>
          ) : (
            <>
              <div className="muted small" style={{ marginBottom: 6 }}>
                {covered} cell(s) covered so far. Gaps in the rpm range you care about are where the
                next pull should go; knock and lean cells are where to stop and fix first.
              </div>
              <OpportunityGrid map={coverage} spark={spark} />
            </>
          )}
        </div>
      </main>
    </div>
  );
}
