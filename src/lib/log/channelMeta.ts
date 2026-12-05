import type { ChannelGroup } from './types';

interface Meta {
  unit: string;
  group: ChannelGroup;
  /** Physically plausible range for a running 4B11. Used by the health gate. */
  plausible?: [number, number];
  /** True when the channel legitimately sits at one value for long stretches. */
  constantOk?: boolean;
}

/**
 * Known EvoScan / MUT channels for the 4B11. Anything not listed still loads and
 * plots — it just gets no unit and no plausibility check.
 */
export const CHANNEL_META: Record<string, Meta> = {
  RPM: { unit: 'rpm', group: 'Engine', plausible: [0, 9000] },
  Speed: { unit: 'km/h', group: 'Engine', plausible: [0, 300], constantOk: true },
  Load: { unit: 'Ev%', group: 'Engine', plausible: [0, 300] },
  // OBD2 calculated load (PID 04): a different scale from Mitsubishi Ev%, kept apart on purpose.
  CalcLoad: { unit: '%', group: 'Engine', plausible: [0, 100] },
  TPS: { unit: '%', group: 'Engine', plausible: [0, 100] },
  Boost: { unit: 'psi', group: 'Engine', plausible: [-15, 40] },
  Octane: { unit: '', group: 'Engine', plausible: [0, 255], constantOk: true },

  MAF_Voltage: { unit: 'V', group: 'Airflow', plausible: [0, 5] },
  Airflow: { unit: 'g/s', group: 'Airflow', plausible: [0, 1200] },

  IPW: { unit: 'ms', group: 'Fuel', plausible: [0, 30] },
  WideBandAF: { unit: 'AFR', group: 'Fuel', plausible: [8, 22] },
  Target_AFR: { unit: 'AFR', group: 'Fuel', plausible: [8, 22], constantOk: true },
  STFT: { unit: '%', group: 'Fuel', plausible: [-30, 30] },
  LTFT: { unit: '%', group: 'Fuel', plausible: [-30, 30], constantOk: true },
  LTFT_Idle: { unit: '%', group: 'Fuel', plausible: [-30, 30], constantOk: true },
  LTFT_Cruise: { unit: '%', group: 'Fuel', plausible: [-30, 30], constantOk: true },
  LTFT_High: { unit: '%', group: 'Fuel', plausible: [-30, 30], constantOk: true },
  'STFT#2': { unit: '%', group: 'Fuel', plausible: [-30, 30] },
  'LTFT_High#2': { unit: '%', group: 'Fuel', plausible: [-30, 30], constantOk: true },
  'LTFT_Mid#2': { unit: '%', group: 'Fuel', plausible: [-30, 30], constantOk: true },

  TimingAdv: { unit: '°', group: 'Spark', plausible: [-25, 60] },
  KnockSum: { unit: 'count', group: 'Spark', plausible: [0, 255], constantOk: true },
  Knock_change: { unit: 'count', group: 'Spark', plausible: [0, 255], constantOk: true },

  Cooltemp: { unit: '°C', group: 'Temps', plausible: [-20, 130] },
  IAT: { unit: '°C', group: 'Temps', plausible: [-20, 100] },
  MAT: { unit: '°C', group: 'Temps', plausible: [-20, 120] },
  Trans_Temp: { unit: '°C', group: 'Temps', plausible: [-20, 160] },

  Baro: { unit: 'kPa', group: 'Engine', plausible: [60, 110], constantOk: true },

  ActiveWGDC: { unit: '%', group: 'Engine', plausible: [0, 100], constantOk: true },

  OddClutchTemp: { unit: '°C', group: 'Trans' },
  EvenClutchTemp: { unit: '°C', group: 'Trans' },
  OddClutchPressure: { unit: 'kPa', group: 'Trans' },
  EvenClutchPressure: { unit: 'kPa', group: 'Trans' },
  OddClutchSlipSpeed: { unit: 'rpm', group: 'Trans' },
  EvenClutchSlipSpeed: { unit: 'rpm', group: 'Trans' },
  OddInputShaftSpeed: { unit: 'rpm', group: 'Trans' },
  EvenInputShaftSpeed: { unit: 'rpm', group: 'Trans' },
};

export function metaFor(name: string): Meta {
  return CHANNEL_META[name] ?? { unit: '', group: 'Other' };
}

export type TempUnit = 'C' | 'F';

/** Channels whose values are degrees Celsius and can be shown in Fahrenheit. */
export const TEMPERATURE_CHANNELS = new Set([
  'Cooltemp', 'IAT', 'MAT', 'Trans_Temp', 'OddClutchTemp', 'EvenClutchTemp',
]);

export function isTemperature(name: string): boolean {
  return TEMPERATURE_CHANNELS.has(name);
}

/**
 * Display a Celsius value in the chosen unit.
 *
 * Conversion happens at display time only. Every threshold in the analysis —
 * the warm-engine filter, the cold-engine phantom-knock rule, the plausible
 * ranges — stays in Celsius so there is one definition of each rather than two
 * that can drift apart.
 */
export function formatTemp(celsius: number, unit: TempUnit, decimals = 0): string {
  if (!Number.isFinite(celsius)) return '—';
  const v = unit === 'F' ? celsius * 9 / 5 + 32 : celsius;
  return `${v.toFixed(decimals)}°${unit}`;
}

export function toDisplayTemp(celsius: number, unit: TempUnit): number {
  return unit === 'F' ? celsius * 9 / 5 + 32 : celsius;
}

/**
 * Whether one sample is physically believable.
 *
 * Sensors rail. A wideband reports 0 before it lights off and 99.9 when the
 * mixture leaves its measurable range, and those are sentinels, not readings —
 * averaging them in poisons any calculation that uses the channel. Judged per
 * sample, so a mostly-good channel keeps its good samples instead of being
 * condemned wholesale.
 */
export function isPlausible(name: string, value: number): boolean {
  if (Number.isNaN(value)) return false;
  const range = CHANNEL_META[name]?.plausible;
  if (!range) return true;
  return value >= range[0] && value <= range[1];
}

/** Columns that carry the time base or free text rather than a measurement. */
export const NON_CHANNEL_COLUMNS = new Set([
  'LogID',
  'LogEntryDate',
  'LogEntryTime',
  'LogEntrySeconds',
  'LogNotes',
  'Custom',
]);
