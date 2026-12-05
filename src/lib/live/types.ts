/**
 * Live data: one sample of every channel at one moment.
 *
 * Channel names follow the EvoScan names the rest of the app already knows
 * (RPM, Load, TPS, KnockSum, WideBandAF, ...), so a recorded live session is an
 * ordinary log to every other tab.
 */
export interface LiveSample {
  /** Seconds since the session started. */
  t: number;
  values: Record<string, number>;
}

export type LiveStatus =
  | { state: 'idle' }
  | { state: 'connecting'; message: string }
  | { state: 'live'; message: string; channels: string[] }
  | { state: 'error'; message: string }
  | { state: 'ended'; message: string };

export interface LiveSource {
  readonly label: string;
  start(onSample: (s: LiveSample) => void, onStatus: (s: LiveStatus) => void): void;
  stop(): void;
}
