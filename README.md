# 4B11 Tuner

A browser-based tuning workbench for the Mitsubishi 4B11 — EcuFlash ROMs and
EvoScan datalogs in one place, with AI-assisted suggestions for MAF scaling and
timing advance.

Everything runs in your browser. Your ROM and logs are parsed locally and are
never uploaded anywhere.

```bash
npm install
npm run dev      # http://localhost:5173
npm test         # 119 tests against the real sample files
npm run build    # static site in dist/
```

`npm run build` produces a plain static site, so it can be served from GitHub
Pages, any static host, or opened straight from disk.

## What it does

### Log viewer

Load one or more EvoScan `.csv` logs and plot any combination of channels on a
shared time base. Drag to zoom a time range, scroll to zoom around the cursor,
shift-drag to pan, double-click to reset. Check and uncheck channels in the
sidebar; click a channel name to give it the left axis. The cursor readout shows
every visible channel's value at the point you are hovering.

Channels sharing a unit share a Y axis by default, so two AFR traces or two
temperatures can be read against each other rather than being drawn at unrelated
magnifications. Railed sensor readings — a wideband's 0 before light-off, or its
99.9 outside the measurable range — are drawn as gaps rather than as data, since
plotting them literally stretches the axis to 0-100 and compresses the real
9-22 AFR signal into a sliver. Both are toggles above the chart, and the cursor
readout still shows the raw value, marked as railed.

Two views tie the log back to the maps you actually edit:

- **Operating points** — RPM against Load, coloured by any third channel, with
  gridlines drawn on the real spark map axes read out of your ROM.
- **Cell coverage** — the same RPM × Load grid filled with sample counts, or the
  mean/median/max of any channel, or knock counts per cell.

### ROM tables

Load your EcuFlash `.xml` definition and the `.bin` it describes. The app
verifies the ROM ID before showing anything — applying the wrong definition
produces tables that look plausible and are entirely wrong, so it refuses rather
than guessing.

All 141 tables in the definition are browsable and editable as heatmap grids in
EcuFlash's own orientation. Edits are quantised to what the ECU can actually
store, so what you see is what would really be written. Cells your logs never
visited are dimmed.

**The app never writes a `.bin`.** You copy a table as TSV and paste it into
EcuFlash. That keeps your existing tool in charge of checksums and flashing, so
there is no path from a bug here to a bad flash.

### AI-assisted tuning

Suggestions are computed by deterministic maths in `src/lib/tune`, not by a
language model. The same logs and the same table always produce the same
numbers.

**MAF scaling** corrects the transfer function from measured fuelling error —
closed-loop fuel trims when the ECU reports them, otherwise wideband AFR against
the ECU's own target. A long-term trim alone is enough, and the informative
channel is chosen by content rather than by name: on this ECU plain `LTFT` reads
zero while the region-specific `LTFT_Cruise` holds the real correction. Railed sensor values (0, 99.9 AFR) are dropped per sample.
Each MAF part is corrected only from samples inside its own voltage range. The
result is smoothed, held monotonic, and capped at 10% change per pass.

**AFR / fuelling** compares your wideband against the ECU's own commanded target
and works out *which table is responsible*, because "3% lean" is not one fault:
it can be a wrong MAF transfer, a wrong fuel map, or wrong injectors, and those
are three different tables.

Only open-loop samples are evidence. In closed loop the ECU's O2 feedback holds
AFR on target no matter how wrong the calibration is, so the error there is ~0 by
construction and measures the feedback loop rather than the tune. It is reported
but never tuned on.

The error is then decomposed in stages, each stage working on what the last left
behind, so no error is charged to two tables at once — which matters because load
and airflow are strongly correlated on a naturally aspirated engine:

1. The part that tracks sensor voltage → the MAF calibration tables.
2. The residual that varies by rpm and load → the Fuel Calibration Map.
3. A flat offset that survives both → injectors, fuel pressure or a global MAF
   gain. It is never smeared into a map. When the definition has an `Injector
   Scaling` table the corrected value is worked out (lean → a smaller cc/min
   figure, so the ECU injects longer); fuel pressure should be ruled out first.

Lift-offs are excluded: on a closed throttle the injectors are cut or ramping
and the wideband is reading a transient, so it is not fuelling evidence. And a
fuel-map cell is never moved against what it actually measures — if its
correction would lean out a cell that is still running lean (because it assumes
the injector offset is already fixed), the cell is held until the offset is
fixed and a new log says otherwise.

The AFR map itself is the *target* — what mixture you are asking for — and is
deliberately not used to correct error. Moving the target to hide an error only
moves the goalposts, and in closed loop the ECU ignores it anyway. It changes
only when you want a different mixture, as the overrun profiles do.

Each cause is ranked by size and carries an **Open this table** button.

**Knock** separates real knock from the sensor mishearing mechanical noise,
because the two need opposite fixes. Real knock is combustion going wrong and the
answer is less timing where it happens; phantom knock is piston slap, injectors,
valvetrain or a loose heat shield, and the answer is the knock-sensitivity tables
at the offending rpm. Retarding timing to chase noise costs power and leaves the
noise still triggering; raising the noise floor to silence real knock removes the
only warning the engine gives before it damages itself.

Each event is judged on load and throttle (knock needs cylinder pressure),
`Knock_change` signal strength, whether it clusters into bursts, whether one rpm
keeps triggering across wildly different loads (a resonance), engine temperature,
and the ROM's own `Knock Control, Active Load Threshold`. The verdict and its
reasoning are shown per event, and each fix routes to the table that performs it.
Raising the noise floor needs a pattern — three or more phantom events at one rpm
— because every step traded there is knock sensitivity given up everywhere.

**Timing advance** works cell by cell on the spark map under one of four
profiles:

| Profile | What it does |
|---|---|
| Economy | Adds timing in the light-load cruise region only. |
| Power | Works mid- and high-load cells toward best torque. |
| Pops & bangs | Drives the closed-throttle overrun cells to about 10° after TDC and enriches the overrun AFR to about 12.0:1. |
| Flames | The same mechanism at about 20° after TDC and 11.2:1, across a wider rpm band. |

The two overrun profiles let you pick the exact block of cells they work on —
RPM from/to and load from/to, chosen from the loaded spark map's own breakpoints
so a window always names whole cells. Which cells your engine passes through on
a closed throttle depends on gearing, exhaust and how you drive, so the defaults
are a starting point rather than an answer. The picker reports how many cells
are selected and how many your logs actually visited, and warns if the window
reaches down into idle or up into real throttle.

Two rules are enforced in code, in every profile:

- **A cell that recorded knock never gets advance.** It gets retard proportional
  to the knock seen.
- **No cell is advanced past the load-dependent ceiling**, or outside the range
  the ROM's own scaling can store.

Cells with too little data are left alone and reported, rather than being given a
confident-looking average of four samples.

The two overrun profiles are the exception to that rule, deliberately. Adding
advance is a correction and needs evidence; retarding the overrun region is a
configuration choice, and which cells the engine passes through on a closed
throttle is known from the map's own axes rather than discovered from a log.
Gating it on coverage would silently do nothing on most logs, since lifting off
is a small fraction of any drive. They set an absolute target past TDC rather
than subtracting a fixed amount — the stock map holds 28-45° here, and no
bounded subtraction from that reaches the far side of TDC, which is the only
place unburnt fuel survives into the exhaust.

**Overrun is three levers, and the overrun profiles analyse all three together.**
Retard past TDC only makes noise if there is unburnt fuel in the exhaust to
light, so the same window is also applied to `AFR Map warm`:

- The lowest load column in the window — the one the stock ROM already enriches
  for decel — is driven to the profile's rich target (scaled by intensity). Every
  copy of the map in the ROM gets the same change. Cells are only ever made
  richer.
- Higher load columns are shared with light cruise, so they are enriched only
  when the logs show them as mostly overrun; otherwise cruise would run rich.
- The logs are then checked for whether the injectors fire at all on a lift.
  If `IPW` reads zero, the decel fuel cut is active, the AFR map is never
  consulted there, and neither change makes a sound — the app says so first,
  since that is the blocker. On the supplied logs the injectors are shut on
  every lift, which is why the stock map's rich overrun column makes no pops.

Every suggested cell carries its sample count, knock count, confidence and the
reason for the change — hover it in the grid.

> **Pops & bangs and flames deliberately burn fuel in the exhaust.** They destroy
> catalytic converters and can damage exhaust valves, manifolds and turbine
> housings. The app warns about this and defaults their aggression low, but the
> risk is real.

### Dyno

A virtual dyno reads wheel horsepower and torque from a road log, for comparison
with a Dynojet sheet. It finds every full-throttle pull in one gear, measures
that gear's rpm-to-speed ratio, and takes road speed from RPM rather than the
Speed channel (EvoScan logs speed in whole km/h, which differentiates into
steps). Power is mass × acceleration plus aero drag and rolling resistance,
times speed; torque is that power at engine rpm, as a Dynojet plots it.

Enter the car's weight with driver, drag coefficient, frontal area and rolling
resistance in the sidebar; drivetrain loss is used only for the crank estimate.
Pulls overlay on shared-rpm power and torque charts. The numbers assume a flat
road, so run the same pull both ways and compare.

Pulls are weather-corrected to SAE J1349 (25 °C, 99 kPa) from the logged IAT and
a barometric pressure you enter (a logged `Baro` channel wins), and aero drag
uses the real air density. A pull with no usable IAT — the ECU reports -40 °C
when the sensor has no reading — is left uncorrected and says so.

### Power (assisted WOT tuning)

The steady-state analyses deliberately discard full-throttle pulls: a pull is one
long rpm transient. The Power tab works on pulls alone, and on the High Octane Spark Map only, treating them the way
they need to be treated — each sample split between the surrounding cells the way
the ECU interpolates, the wideband shifted back by its transport delay (adjustable,
250 ms default), and knock counted on every sample.

- **Where power can improve** — every spark cell the pulls ran through, judged on
  what was measured: knock, lean, richer than best power, the ECU running well
  under the map (knock control or IAT/cam corrections taking timing away), or
  knock-free headroom below the safety ceiling. Safety problems rank first.
- **Step 1 · Ignition timing** — retards the spark cells where real knock was
  logged during pulls (phantom knock, as judged by the knock assistant, is
  ignored), and offers a +1° *test step* in knock-free cells that are not next to
  a knocking cell, not lean, and not already being pulled by the ECU. Knock retard
  can be applied on its own. Warns when Octane is not logged, since the ECU
  blends the High and Low Octane maps by its octane learning.
- **Step 2 · WOT AFR targets** — moves WOT targets toward best-power mixture
  (12.6 by default, adjustable) by at most 0.2 AFR a pass. Only where the
  measured AFR already tracks the commanded target, the intake air is not hot,
  and the cell did not knock; a knocking cell is made richer instead. Never
  leaner than 13.0. Applied to every copy of the warm AFR map.
- **Step 3 · Timing sweep** — mark baseline pulls on the current tune and test
  pulls after adding a degree. The dyno compares torque band by band against the
  run-to-run noise measured from repeated baseline pulls: bands still gaining get
  another degree, bands at MBT give the degree back (knock margin for free), and
  any band that knocked loses two.

### Live (real-time pull coach)

Streams the car into the app while you drive, through your Tactrix OpenPort 2.0
and, optionally, a wideband on its own serial cable. A small helper,
`helper/tuner_link.py`, runs on the laptop and serves the data on localhost only
(see [helper/README.md](helper/README.md)). EvoScan must be closed while it runs,
because only one program can hold the cable.

- **Pull coach**: waits for a warm engine and cool intake air, has you settle at
  the start rpm, then calls *full throttle now* and *lift* at the rpm you set.
  It speaks the cues, so the driver never has to read the screen.
- **Alarms**: knock and lean-at-full-throttle sound a tone and a spoken warning
  the moment they appear.
- **Each pull is judged** as good, knock, lean, gear change or too short.
- **Coverage map**: shows which High Octane spark cells the session has reached,
  and where knock or lean showed up, so you know where the next pull should go.
- **Save as log**: turns the session into an ordinary log for the Tune, Power
  and Dyno tabs. *Replay a log* runs the coach over a saved CSV with no car.

### Optional Claude layer

Off by default and not needed for anything above. Supply your own Anthropic API
key and it will explain the computed suggestions in plain English and answer
follow-up questions. For the overrun profiles it is given the whole adjustment
— spark map changes, AFR map changes, what the logs show on the overrun, and the
current fuel-cut tables — and asked to judge them as one change. The key is
stored in your browser only, and the request carries the computed summary,
changed cells and those few fuel-cut tables — never your ROM.

## Load scale

A logger profile and a ROM definition can disagree about how a raw load value
becomes Ev% — this definition alone carries scalings differing by exactly two.
When they disagree every cell attribution silently lands in the wrong column,
with full-throttle samples filed under cruise, while every number on screen still
looks reasonable.

The ECU settles it. Commanded AFR is looked up from the ROM's own AFR map at the
true rpm and load, so the interpretation that best reproduces the logged
`Target_AFR` from that map is the correct one. The app derives the factor that
way, reports it, and applies it everywhere log load meets a ROM axis. On the
supplied logs it finds ×2: 0.08 AFR of disagreement corrected against 1.84
untouched.

## Datalog health

Bad channels do not announce themselves. A coolant sensor stuck at -13 °C
produces graphs that look perfectly reasonable and recommendations that are
worthless, so the app checks every channel before it analyses anything: stuck
values, physically implausible ranges, missing columns, and fuel trims that
carry no correction information.

Above the chart it also says what to *change* about the logging setup, since
most of what limits a tune is the data rather than the analysis. Each item is an
action with a stated payoff: a sample rate too coarse to resolve a pull, channels
requested with the wrong MUT id, channels that cannot answer on this car at all
(dual-clutch requests on a manual, boost on a naturally aspirated engine) and are
therefore pure overhead on every sample, and regions of the map never driven.

Anything that fails is badged in the channel list and explained in the summary at
the top of the viewer. Where a broken channel makes an analysis impossible — no
fuel feedback at all, or no knock signal — the recommender returns a blocked
result saying what to fix, rather than producing numbers.

On the supplied sample logs it correctly reports that `IAT` is pinned at -40,
`MAT` is unscaled raw counts, `Cooltemp` never warms in the drive logs, and
`STFT` is not being logged at all — while still finding `WideBandAF` usable once
its rail values are dropped.

## Layout

```
src/lib/log/     CSV parsing, channel metadata, health gate
src/lib/rom/     definition XML, scaling expressions, table reads, ROM identity
src/lib/tune/    sample binning, MAF, timing and overrun-fuel recommenders, tune profiles
src/lib/dyno/    virtual dyno: pull detection, power and torque from a road log
src/lib/live/    live sources, recorder, pull coach and voice cues
src/lib/ai/      optional Claude explanation layer
src/components/  viewer, table and tuning UI
src/pages/       the six tabs
helper/          tuner_link.py: OpenPort 2.0 + wideband to the Live tab
samples/         the ROM, definition and logs the tests run against
tests/           126 tests, against those real files and synthetic pulls
```

## Notes on the defaults

The advance ceilings, knock-per-degree ratio and per-profile step sizes in
`src/lib/tune/profiles.ts` are conservative defaults for a naturally aspirated
4B11 on pump fuel. They are not measurements from any particular engine. They
are the numbers most worth replacing with real data.
