import { parseEvoScanCsv } from '../log/parseEvoScanCsv';
import type { LogFile } from '../log/types';
import type { LiveSample } from './types';

/**
 * Keeps every live sample and turns the session into an EvoScan-format log.
 *
 * Writing the same CSV EvoScan writes means a live session needs no special
 * handling anywhere else: the dyno, the Power tab and the AI tuning tab load it
 * exactly as they load a log from EvoScan.
 */
export class LiveRecorder {
  private rows: LiveSample[] = [];
  private names: string[] = [];
  private seen = new Set<string>();

  add(s: LiveSample): void {
    for (const name of Object.keys(s.values)) {
      if (!this.seen.has(name)) { this.seen.add(name); this.names.push(name); }
    }
    this.rows.push(s);
  }

  get length(): number { return this.rows.length; }
  get channels(): string[] { return [...this.names]; }
  get duration(): number { return this.rows.length ? this.rows[this.rows.length - 1].t : 0; }

  clear(): void { this.rows = []; this.names = []; this.seen.clear(); }

  /** The session (or the part after `fromT`) as EvoScan CSV text. */
  toCsv(fromT = -Infinity): string {
    const header = ['LogID', 'LogEntrySeconds', ...this.names];
    const lines = [header.join(',')];
    let id = 0;
    for (const r of this.rows) {
      if (r.t < fromT) continue;
      const cells = this.names.map((n) => {
        const v = r.values[n];
        return v === undefined || !Number.isFinite(v) ? '' : String(Math.round(v * 10000) / 10000);
      });
      lines.push([id++, r.t.toFixed(3), ...cells].join(','));
    }
    return lines.join('\n');
  }

  /** The session so far as a LogFile, for the analyses. Null until there is data. */
  snapshot(name = 'live session', fromT = -Infinity): LogFile | null {
    if (this.rows.filter((r) => r.t >= fromT).length < 2) return null;
    return parseEvoScanCsv(this.toCsv(fromT), name, `live-${name}`);
  }
}
