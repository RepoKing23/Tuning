import type { TableData } from '../../lib/rom/readTable';
import type { Opportunity, OpportunityKind, OpportunityMap } from '../../lib/tune/wot';

/**
 * Cell fills, readable under the grid's dark text. Safety colours (knock, lean)
 * are the warm ones so they are found first; gains are cool.
 */
export const OPPORTUNITY_STYLE: Record<OpportunityKind, { fill: string; label: string; hint: string }> = {
  knock: { fill: '#f08080', label: 'Knock', hint: 'Knocked during pulls — fix first' },
  lean: { fill: '#f4a261', label: 'Lean', hint: 'Leaner than is safe at WOT' },
  rich: { fill: '#7fb8f0', label: 'Rich', hint: 'Richer than best power — AFR gain' },
  headroom: { fill: '#7dd3a8', label: 'Headroom', hint: 'Knock-free, below the ceiling — timing sweep candidate' },
  ecuPulling: { fill: '#e9cf6b', label: 'ECU pulling', hint: 'ECU ran well under the map — find out why' },
  atCeiling: { fill: '#b8bcc6', label: 'At ceiling', hint: 'Knock-free, already at the safety ceiling' },
  ok: { fill: '#cfd3da', label: 'OK', hint: 'Nothing to change' },
  unlogged: { fill: '#2a2f38', label: 'No data', hint: 'No full-throttle data yet' },
};

export function OpportunityGrid({
  map, spark, onPick,
}: {
  map: OpportunityMap;
  spark: TableData;
  onPick?(o: Opportunity): void;
}) {
  // Show only the rows and columns WOT reached, plus one either side, so the
  // grid is about where power is made rather than 260 mostly-empty cells.
  const used = map.grid.flat().filter((o) => o.kind !== 'unlogged');
  if (used.length === 0) return <div className="muted small">No WOT cells logged yet.</div>;
  const rLo = Math.max(0, Math.min(...used.map((o) => o.row)) - 1);
  const rHi = Math.min(spark.ny - 1, Math.max(...used.map((o) => o.row)) + 1);
  const cLo = Math.max(0, Math.min(...used.map((o) => o.col)) - 1);
  const cHi = Math.min(spark.nx - 1, Math.max(...used.map((o) => o.col)) + 1);
  const rows = Array.from({ length: rHi - rLo + 1 }, (_, i) => rLo + i);
  const cols = Array.from({ length: cHi - cLo + 1 }, (_, i) => cLo + i);

  return (
    <>
      <div className="row small" style={{ gap: 10, marginBottom: 8 }}>
        {(Object.keys(OPPORTUNITY_STYLE) as OpportunityKind[])
          .filter((k) => k === 'unlogged' || map.counts[k] > 0)
          .map((k) => (
            <span className="row" key={k} style={{ gap: 5 }} title={OPPORTUNITY_STYLE[k].hint}>
              <span style={{
                width: 11, height: 11, borderRadius: 2, display: 'inline-block',
                background: OPPORTUNITY_STYLE[k].fill, border: '1px solid var(--border)',
              }} />
              {OPPORTUNITY_STYLE[k].label}
              {k !== 'unlogged' && <span className="muted">{map.counts[k]}</span>}
            </span>
          ))}
      </div>
      <div className="grid-scroll">
        <table className="tune">
          <thead>
            <tr>
              <th>rpm \ Ev%</th>
              {cols.map((c) => <th key={c}>{spark.x.values[c]}</th>)}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r}>
                <th>{spark.y.values[r]}</th>
                {cols.map((c) => {
                  const o = map.grid[r][c];
                  const style = OPPORTUNITY_STYLE[o.kind];
                  return (
                    <td
                      key={c}
                      title={o.detail}
                      onClick={() => onPick?.(o)}
                      style={{
                        background: style.fill,
                        color: o.kind === 'unlogged' ? 'var(--muted)' : undefined,
                        textAlign: 'center',
                        cursor: onPick ? 'pointer' : 'default',
                      }}
                    >
                      {o.kind === 'unlogged' ? '·' : o.title || style.label[0]}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
