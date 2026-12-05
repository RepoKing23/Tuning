import { useMemo, useState } from 'react';
import { activeLogs, useProject } from '../state/project';
import { readTable } from '../lib/rom/readTable';
import type { TableData } from '../lib/rom/readTable';
import { FileBar } from '../components/FileBar';
import { TableGrid } from '../components/tables/TableGrid';
import { CopyOut } from '../components/tables/CopyOut';
import { DynoChart } from '../components/dyno/DynoChart';
import type { DynoSeries } from '../components/dyno/DynoChart';
import { OpportunityGrid, OPPORTUNITY_STYLE } from '../components/power/OpportunityGrid';
import { perLogLoadScales } from '../lib/log/loadScale';
import { getPowerUnits, getVehicle } from '../lib/dyno/prefs';
import { toHp, toLbFt } from '../lib/dyno/dyno';
import { WIDEBAND_LAG_S } from '../lib/tune/binning';
import {
  compareTimingSweep, DEFAULT_OPPORTUNITY_OPTIONS, DEFAULT_SWEEP_OPTIONS, DEFAULT_WOT_AFR_OPTIONS,
  DEFAULT_WOT_OPTIONS, DEFAULT_WOT_TIMING_OPTIONS, extractWotPulls, powerOpportunities,
  recommendWotAfr, recommendWotTiming,
} from '../lib/tune/wot';
import { analyseKnock } from '../lib/tune/knock';
import type { SweepVerdict, WotPull } from '../lib/tune/wot';
import type { Recommendation } from '../lib/tune/types';

const AFR_MAP = 'AFR Map warm';
/**
 * The Power tab tunes the High Octane map only. It is the map the ECU runs at
 * full octane learning, and keeping every analysis on one map means the logged
 * timing is always compared against the same numbers being edited.
 */
const SPARK_MAP = 'High Octane Spark Map';
const KNOCK_THRESHOLD = 'Knock Control, Active Load Threshold';

const VERDICT_BADGE: Record<SweepVerdict, { cls: string; label: string }> = {
  gaining: { cls: 'ok', label: 'gaining' },
  flat: { cls: 'suspect', label: 'at MBT' },
  losing: { cls: 'dead', label: 'past MBT' },
  knock: { cls: 'dead', label: 'knock' },
  noTimingChange: { cls: '', label: 'no timing change' },
  noData: { cls: '', label: 'no data' },
};

export interface PowerPageProps {
  onOpenTable?(name: string): void;
}

/**
 * Assisted WOT tuning: find where the engine is leaving power, then go after it
 * one measured step at a time.
 */
export function PowerPage({ onOpenTable }: PowerPageProps = {}) {
  const project = useProject();
  const logs = activeLogs(project);
  const units = getPowerUnits();
  const torqueUnit = units === 'metric' ? 'N·m' : 'lb·ft';

  const [bestPowerAfr, setBestPowerAfr] = useState(DEFAULT_WOT_AFR_OPTIONS.bestPowerAfr);
  const [lag, setLag] = useState(WIDEBAND_LAG_S);
  const [minWeight, setMinWeight] = useState(DEFAULT_WOT_AFR_OPTIONS.minWeight);
  const [baseIds, setBaseIds] = useState<string[]>([]);
  const [testIds, setTestIds] = useState<string[]>([]);
  const [hoverRpm, setHoverRpm] = useState<number | null>(null);
  const [picked, setPicked] = useState<string | null>(null);

  const def = project.definition?.definition ?? null;
  const rom = project.rom?.bytes ?? null;
  const ready = !!def && !!rom && project.identity?.matches === true;

  const tableByName = useMemo(() => {
    if (!ready || !def || !rom) return () => null as TableData | null;
    return (name: string) => {
      const t = def.tables.find((x) => x.name === name);
      return t ? readTable(rom, def, t) : null;
    };
  }, [ready, def, rom]);

  const spark = useMemo(() => tableByName(SPARK_MAP), [tableByName]);
  const afrTables = useMemo(() => {
    if (!ready || !def || !rom) return [];
    return def.tables.filter((t) => t.name === AFR_MAP).map((t) => readTable(rom, def, t));
  }, [ready, def, rom]);

  const scales = useMemo(
    () => perLogLoadScales(logs.map((l) => l.log), afrTables[0] ?? null),
    [logs, afrTables],
  );

  const inputs = useMemo(
    () => logs.map(({ log, health }) => ({ log, health, loadScale: scales.byLog.get(log.id)?.factor })),
    [logs, scales],
  );
  const wot = useMemo(() => extractWotPulls(
    inputs, { ...DEFAULT_WOT_OPTIONS, wbLagSeconds: lag }, { vehicle: getVehicle() },
  ), [inputs, lag]);

  /** Knock events the knock assistant judged to be sensor noise. */
  const phantom = useMemo(() => {
    const a = analyseKnock(inputs, {
      loadScale: scales.combined.factor,
      activeLoadThreshold: tableByName(KNOCK_THRESHOLD),
      maxRetardDeg: 6,
    });
    return new Set(a.events.filter((e) => e.verdict === 'phantom').map((e) => `${e.logName}@${e.time}`));
  }, [inputs, scales, tableByName]);

  const wotTiming = useMemo(
    () => (spark ? recommendWotTiming(wot.pulls, spark, logs.map((l) => l.log), {
      ...DEFAULT_WOT_TIMING_OPTIONS,
      minWeight,
      isPhantom: (logName, t) => phantom.has(`${logName}@${t}`),
    }) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [wot, spark, phantom, minWeight],
  );

  const opportunities = useMemo(
    () => (spark ? powerOpportunities(wot.pulls, spark, {
      ...DEFAULT_OPPORTUNITY_OPTIONS, bestPowerAfr, minWeight,
    }) : null),
    [wot, spark, bestPowerAfr, minWeight],
  );

  const wotAfr = useMemo(
    () => (afrTables[0] ? recommendWotAfr(wot.pulls, afrTables[0], {
      ...DEFAULT_WOT_AFR_OPTIONS, bestPowerAfr, minWeight,
    }) : null),
    [wot, afrTables, bestPowerAfr, minWeight],
  );

  const pullById = (id: string) => wot.pulls.find((p) => p.id === id);
  const basePulls = baseIds.map(pullById).filter((p): p is WotPull => !!p);
  const testPulls = testIds.map(pullById).filter((p): p is WotPull => !!p);

  const sweep = useMemo(
    () => (spark && basePulls.length && testPulls.length
      ? compareTimingSweep(basePulls, testPulls, spark, DEFAULT_SWEEP_OPTIONS)
      : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [spark, baseIds.join('|'), testIds.join('|'), wot],
  );

  const labelOf = (p: WotPull) => `Pull ${wot.pulls.indexOf(p) + 1}`;
  const torque = (nm: number) => (units === 'metric' ? nm : toLbFt(nm));

  const setRole = (id: string, role: 'base' | 'test' | null) => {
    setBaseIds((b) => (role === 'base' ? [...b.filter((x) => x !== id), id] : b.filter((x) => x !== id)));
    setTestIds((t) => (role === 'test' ? [...t.filter((x) => x !== id), id] : t.filter((x) => x !== id)));
  };

  const apply = (
    tables: TableData[], rec: Recommendation, onlyConfident: boolean, only?: Set<string>,
  ) => {
    for (const t of tables) {
      for (const [key, s] of rec.suggestions) {
        if (only && !only.has(key)) continue;
        if (onlyConfident && s.confidence < 0.5) continue;
        const [r, c] = key.split(',').map(Number);
        project.setEdit(t.def.id, r, c, s.value);
      }
    }
  };

  const sweepSeries: DynoSeries[] = [
    ...basePulls.filter((p) => p.dyno).map((p, i) => ({
      id: `b${p.id}`, label: `Baseline · ${labelOf(p)}`, color: i === 0 ? '#3987e5' : '#9085e9',
      points: p.dyno!.points.map((pt) => ({ x: pt.rpm, y: torque(pt.torqueNm) })),
    })),
    ...testPulls.filter((p) => p.dyno).map((p, i) => ({
      id: `t${p.id}`, label: `Test · ${labelOf(p)}`, color: i === 0 ? '#d95926' : '#c98500',
      points: p.dyno!.points.map((pt) => ({ x: pt.rpm, y: torque(pt.torqueNm) })),
    })),
  ];
  const sweepDomain: [number, number] = sweepSeries.length
    ? [
        Math.floor(Math.min(...sweepSeries.map((s) => s.points[0]?.x ?? 7000)) / 500) * 500,
        Math.ceil(Math.max(...sweepSeries.map((s) => s.points[s.points.length - 1]?.x ?? 1000)) / 500) * 500,
      ]
    : [1000, 7000];

  const bestPull = wot.pulls.filter((p) => p.dyno).reduce<WotPull | null>(
    (a, b) => (!a || b.dyno!.peakPowerKw > a.dyno!.peakPowerKw ? b : a), null,
  );
  const totalKnock = wot.pulls.reduce((n, p) => n + p.knockCounts, 0);
  const pickedOpp = picked && opportunities
    ? opportunities.ranked.find((o) => `${o.row},${o.col}` === picked) ?? null
    : null;

  return (
    <div className="main">
      <aside className="sidebar wide">
        <FileBar />
        <div className="panel">
          <h2>Power assistant</h2>
          <div className="muted small" style={{ marginBottom: 10 }}>
            Works only on full-throttle pulls: finds where your engine is leaving power, then
            moves AFR and timing toward it one measured step at a time.
          </div>
          <div className="small">
            Spark map: <strong>{SPARK_MAP}</strong>
          </div>
          <div className="muted" style={{ fontSize: 11 }}>
            Timing analysis and suggestions use the High Octane map only. The Low Octane and
            Economode maps are never read or changed here.
          </div>
          <label className="small" style={{ display: 'block', marginTop: 10 }}>
            Best-power AFR: {bestPowerAfr.toFixed(1)}
            <input type="range" min={11.8} max={13.0} step={0.1} value={bestPowerAfr}
              onChange={(e) => setBestPowerAfr(Number(e.target.value))} style={{ width: '100%' }} />
          </label>
          <div className="muted" style={{ fontSize: 11 }}>
            An NA 4B11 on pump fuel usually peaks around 12.5-12.8. Stay richer (12.2-12.4) if the
            engine is worked hard, runs hot intake air, or lacks a wideband you trust.
          </div>
          <label className="small" style={{ display: 'block', marginTop: 10 }}>
            Wideband delay: {(lag * 1000).toFixed(0)} ms
            <input type="range" min={0} max={0.6} step={0.05} value={lag}
              onChange={(e) => setLag(Number(e.target.value))} style={{ width: '100%' }} />
          </label>
          <div className="muted" style={{ fontSize: 11 }}>
            How far the AFR reading trails the engine. Check it in the log viewer: the time
            between Target_AFR stepping rich and WideBandAF following.
          </div>
          <label className="small" style={{ display: 'block', marginTop: 10 }}>
            Evidence needed per cell: {minWeight.toFixed(1)} samples
            <input type="range" min={0.5} max={4} step={0.5} value={minWeight}
              onChange={(e) => setMinWeight(Number(e.target.value))} style={{ width: '100%' }} />
          </label>
        </div>
      </aside>

      <main className="content">
        {!ready ? (
          <div className="notice info">
            <strong>Load a ROM and definition first</strong>
            The power assistant compares your pulls with the real spark and AFR maps in your
            <code> .bin</code>, so it needs both it and the matching EcuFlash <code>.xml</code>.
          </div>
        ) : logs.length === 0 ? (
          <div className="notice info">
            <strong>Load a log with full-throttle pulls</strong>
            Hold full throttle in 3rd or 4th from about 2500 rpm to near the redline, on a flat
            road. Log RPM, Load, TPS, Speed, TimingAdv, KnockSum, WideBandAF, Target_AFR and IAT.
          </div>
        ) : wot.pulls.length === 0 ? (
          <div className="notice warn">
            <strong>No full-throttle pulls found</strong>
            A pull needs a steady throttle near its maximum while rpm climbs at least 800 rpm in one gear.
            {wot.notes.length > 0 && <ul>{wot.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
          </div>
        ) : (
          <>
            <div className="stat-row">
              <div className="stat">
                <div className="muted small">WOT pulls</div>
                <div className="stat-value">{wot.pulls.length}</div>
                <div className="muted small">{wot.pulls.filter((p) => p.dyno).length} read by the dyno</div>
              </div>
              <div className="stat">
                <div className="muted small">Best pull</div>
                <div className="stat-value">
                  {bestPull?.dyno ? (units === 'metric' ? bestPull.dyno.peakPowerKw : toHp(bestPull.dyno.peakPowerKw)).toFixed(0) : '—'}
                  <span className="muted small"> {units === 'metric' ? 'kW' : 'whp'}</span>
                </div>
                <div className="muted small">{bestPull ? `${labelOf(bestPull)} · ${bestPull.dyno!.peakPowerRpm.toFixed(0)} rpm` : ''}</div>
              </div>
              <div className="stat">
                <div className="muted small">Knock during pulls</div>
                <div className="stat-value" style={{ color: totalKnock ? '#f08080' : undefined }}>{totalKnock}</div>
                <div className="muted small">{totalKnock ? 'counts — sort this before adding power' : 'clean'}</div>
              </div>
            </div>

            {wot.notes.length > 0 && (
              <div className="notice warn">
                <strong>About these logs</strong>
                <ul>{wot.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>
              </div>
            )}

            {opportunities && spark && (
              <div className="panel">
                <h2>Where power can improve · {spark.def.name}</h2>
                <div className="muted small" style={{ marginBottom: 8 }}>
                  Every cell your pulls ran through, judged on what was measured there. Safety
                  problems are listed first: power found on top of knock or a lean mixture is
                  not power you can keep. Click a cell for the detail.
                </div>
                <OpportunityGrid map={opportunities} spark={spark} onPick={(o) => setPicked(`${o.row},${o.col}`)} />
                {pickedOpp && (
                  <div className="notice info" style={{ marginTop: 8 }}>
                    <strong>{OPPORTUNITY_STYLE[pickedOpp.kind].label}</strong>{pickedOpp.detail}
                  </div>
                )}
                {opportunities.ranked.length > 0 ? (
                  <>
                    <div className="group-title" style={{ marginTop: 12 }}>Do these in order</div>
                    <ol className="small" style={{ margin: '4px 0 0 18px', padding: 0 }}>
                      {opportunities.ranked.slice(0, 8).map((o) => (
                        <li key={`${o.row},${o.col}`} style={{ marginBottom: 4 }}>
                          <span className="badge" style={{ background: OPPORTUNITY_STYLE[o.kind].fill, color: '#0d1117' }}>
                            {OPPORTUNITY_STYLE[o.kind].label}
                          </span>{' '}
                          <span className="muted">{o.detail}</span>
                        </li>
                      ))}
                    </ol>
                    {opportunities.ranked.length > 8 && (
                      <div className="muted small">…and {opportunities.ranked.length - 8} more in the grid.</div>
                    )}
                  </>
                ) : (
                  <div className="muted small" style={{ marginTop: 8 }}>
                    Nothing to act on in the cells these pulls covered.
                  </div>
                )}
              </div>
            )}

            {wotTiming && spark && (() => {
              const edits = project.edits[spark.def.id] ?? {};
              return (
                <div className="panel">
                  <div className="row" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
                    <div>
                      <h2 style={{ margin: 0 }}>Step 1 · Ignition timing</h2>
                      <div className="muted small mono">
                        {spark.def.name} · {wotTiming.retardKeys.size} knock retard ·{' '}
                        {wotTiming.suggestions.size - wotTiming.retardKeys.size} test advance
                      </div>
                    </div>
                    <div className="row">
                      <button
                        className={wotTiming.retardKeys.size ? 'primary' : ''}
                        onClick={() => apply([spark], wotTiming, false, wotTiming.retardKeys)}
                        disabled={!wotTiming.retardKeys.size}
                      >
                        Apply knock retard only
                      </button>
                      <button
                        onClick={() => apply([spark], wotTiming, false)}
                        disabled={!wotTiming.suggestions.size}
                        title={wotTiming.retardKeys.size ? 'Retard and test advance together' : undefined}
                      >
                        Apply all
                      </button>
                      <button onClick={() => onOpenTable?.(spark.def.name)}>Open in ROM Tables</button>
                      <CopyOut table={spark} edits={edits} suggestions={wotTiming.suggestions} showSuggestions />
                    </div>
                  </div>
                  <div className={`notice ${wotTiming.retardKeys.size ? 'warn' : 'good'}`}>
                    {wotTiming.message}
                    {wotTiming.notes.length > 0 && <ul>{wotTiming.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
                  </div>
                  <TableGrid
                    table={spark}
                    edits={edits}
                    suggestions={wotTiming.suggestions}
                    showSuggestions
                    onEdit={(r, c, v) => project.setEdit(spark.def.id, r, c, v)}
                  />
                  <div className="muted small" style={{ marginTop: 6 }}>
                    Retard where real knock was logged is a correction. Advance is a +1° test step
                    in knock-free cells only — it is not assumed to make power. Flash it, do the
                    same pulls again, and let Step 3 measure whether each degree earned its place.
                  </div>
                </div>
              );
            })()}

            {wotAfr && afrTables[0] && (() => {
              const afr = afrTables[0];
              const edits = project.edits[afr.def.id] ?? {};
              return (
                <div className="panel">
                  <div className="row" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
                    <div>
                      <h2 style={{ margin: 0 }}>Step 2 · WOT AFR targets</h2>
                      <div className="muted small mono">
                        {afr.def.name} · {wotAfr.suggestions.size} suggested
                        {afrTables.length > 1 ? ` · applied to all ${afrTables.length} copies` : ''}
                      </div>
                    </div>
                    <div className="row">
                      <button onClick={() => apply(afrTables, wotAfr, true)} disabled={!wotAfr.suggestions.size}>Apply confident only</button>
                      <button onClick={() => apply(afrTables, wotAfr, false)} disabled={!wotAfr.suggestions.size}>Apply all</button>
                      <button onClick={() => onOpenTable?.(AFR_MAP)}>Open in ROM Tables</button>
                      <CopyOut table={afr} edits={edits} suggestions={wotAfr.suggestions} showSuggestions />
                    </div>
                  </div>
                  <div className={`notice ${wotAfr.status === 'blocked' ? 'warn' : 'good'}`}>
                    {wotAfr.message}
                    {wotAfr.notes.length > 0 && <ul>{wotAfr.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
                  </div>
                  <TableGrid
                    table={afr}
                    edits={edits}
                    suggestions={wotAfr.suggestions}
                    showSuggestions
                    onEdit={(r, c, v) => afrTables.forEach((t) => project.setEdit(t.def.id, r, c, v))}
                  />
                  <div className="muted small" style={{ marginTop: 6 }}>
                    Lower is richer. A leaner mixture burns faster, so best timing moves once AFR
                    changes: after leaning WOT, re-check timing with Step 3.
                  </div>
                </div>
              );
            })()}

            {spark && (
              <div className="panel">
                <h2>Step 3 · Confirm timing on the dyno</h2>
                <ol className="small muted" style={{ margin: '0 0 10px 18px', padding: 0 }}>
                  <li>Do two or three pulls on your current tune, same gear and road. Mark them <strong>Baseline</strong>.</li>
                  <li>Apply the +1° test step from Step 1 (or your own change), flash, and do the same pulls. Mark them <strong>Test</strong>.</li>
                  <li>The assistant compares torque band by band: keep the degree where it made torque, give it back where it did not.</li>
                  <li>Load the new ROM and repeat until every band is at MBT or the safety ceiling.</li>
                </ol>
                <div className="grid-scroll" style={{ marginBottom: 10 }}>
                  <table className="tune events">
                    <thead>
                      <tr>
                        <th style={{ textAlign: 'left' }}>Pull</th>
                        <th style={{ textAlign: 'left' }}>Log</th>
                        <th>RPM</th>
                        <th>Peak</th>
                        <th>AFR</th>
                        <th>Knock</th>
                        <th>Baseline</th>
                        <th>Test</th>
                      </tr>
                    </thead>
                    <tbody>
                      {wot.pulls.map((p) => (
                        <tr key={p.id}>
                          <td style={{ textAlign: 'left' }}>{labelOf(p)}</td>
                          <td style={{ textAlign: 'left' }} title={p.logName}>
                            <div style={{ maxWidth: 170, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                              {p.logName} <span className="muted">@{p.startTime.toFixed(0)}s</span>
                            </div>
                          </td>
                          <td>{p.rpmStart.toFixed(0)}–{p.rpmEnd.toFixed(0)}</td>
                          <td>
                            {p.dyno
                              ? `${(units === 'metric' ? p.dyno.peakPowerKw : toHp(p.dyno.peakPowerKw)).toFixed(0)} ${units === 'metric' ? 'kW' : 'whp'}`
                              : <span className="muted" title="Too short or not one gear for the dyno">—</span>}
                          </td>
                          <td>{Number.isFinite(p.afrMin) ? `${p.afrMin.toFixed(1)}–${p.afrMax.toFixed(1)}` : '—'}</td>
                          <td style={{ color: p.knockCounts ? '#9c2b2b' : undefined }}>{p.knockCounts}</td>
                          <td>
                            <input type="checkbox" disabled={!p.dyno} checked={baseIds.includes(p.id)}
                              onChange={(e) => setRole(p.id, e.target.checked ? 'base' : null)} />
                          </td>
                          <td>
                            <input type="checkbox" disabled={!p.dyno} checked={testIds.includes(p.id)}
                              onChange={(e) => setRole(p.id, e.target.checked ? 'test' : null)} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {!sweep ? (
                  <div className="muted small">Mark at least one baseline and one test pull to compare.</div>
                ) : (
                  <>
                    <div className={`notice ${sweep.status === 'blocked' ? 'warn' : 'good'}`}>
                      <strong>{sweep.status === 'blocked' ? 'Cannot compare' : 'Sweep result'}</strong>
                      {sweep.message}
                      {sweep.notes.length > 0 && <ul>{sweep.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
                    </div>

                    {sweepSeries.length > 0 && (
                      <>
                        <div className="row small" style={{ gap: 12, margin: '8px 0 6px' }}>
                          {sweepSeries.map((s) => (
                            <span className="row" key={s.id} style={{ gap: 5 }}>
                              <span style={{ width: 14, height: 2, background: s.color, display: 'inline-block' }} />
                              {s.label}
                            </span>
                          ))}
                        </div>
                        <DynoChart series={sweepSeries} xDomain={sweepDomain} yLabel="Torque"
                          unit={torqueUnit} hoverRpm={hoverRpm} onHover={setHoverRpm} />
                      </>
                    )}

                    {sweep.bands.length > 0 && (
                      <div className="grid-scroll" style={{ margin: '10px 0' }}>
                        <table className="tune events">
                          <thead>
                            <tr>
                              <th>rpm</th>
                              <th>Baseline</th>
                              <th>Test</th>
                              <th>Δ torque</th>
                              <th>Δ timing</th>
                              <th>Verdict</th>
                              <th style={{ textAlign: 'left' }}>Why</th>
                            </tr>
                          </thead>
                          <tbody>
                            {sweep.bands.map((b) => (
                              <tr key={b.rpm}>
                                <td>{b.rpm}</td>
                                <td>{Number.isFinite(b.baseTorque) ? torque(b.baseTorque).toFixed(0) : '—'}</td>
                                <td>{Number.isFinite(b.testTorque) ? torque(b.testTorque).toFixed(0) : '—'}</td>
                                <td className={b.gainPct > sweep.noisePct ? 'delta-up' : b.gainPct < -sweep.noisePct ? 'delta-down' : ''}>
                                  {Number.isFinite(b.gainPct) ? `${b.gainPct >= 0 ? '+' : ''}${b.gainPct.toFixed(1)}%` : '—'}
                                </td>
                                <td>{Number.isFinite(b.deltaAdv) ? `${b.deltaAdv >= 0 ? '+' : ''}${b.deltaAdv.toFixed(1)}°` : '—'}</td>
                                <td><span className={`badge ${VERDICT_BADGE[b.verdict].cls}`}>{VERDICT_BADGE[b.verdict].label}</span></td>
                                <td style={{ textAlign: 'left', whiteSpace: 'normal', minWidth: 260, color: 'var(--text)', fontWeight: 400 }}>{b.note}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}

                    {sweep.status === 'ok' && (() => {
                      const rec = sweep.recommendation;
                      const edits = project.edits[spark.def.id] ?? {};
                      return (
                        <>
                          <div className="row" style={{ justifyContent: 'space-between', margin: '10px 0' }}>
                            <div>
                              <strong>{spark.def.name}</strong>
                              <div className="muted small mono">{rec.message}</div>
                            </div>
                            <div className="row">
                              <button onClick={() => apply([spark], rec, true)} disabled={!rec.suggestions.size}>Apply confident only</button>
                              <button onClick={() => apply([spark], rec, false)} disabled={!rec.suggestions.size}>Apply all</button>
                              <CopyOut table={spark} edits={edits} suggestions={rec.suggestions} showSuggestions />
                            </div>
                          </div>
                          <TableGrid
                            table={spark}
                            edits={edits}
                            suggestions={rec.suggestions}
                            showSuggestions
                            onEdit={(r, c, v) => project.setEdit(spark.def.id, r, c, v)}
                          />
                          <div className="muted small" style={{ marginTop: 6 }}>
                            Suggestions are relative to the ROM you have loaded, so load the ROM the
                            test pulls ran on before applying.
                          </div>
                        </>
                      );
                    })()}
                  </>
                )}
              </div>
            )}
          </>
        )}
      </main>
    </div>
  );
}
