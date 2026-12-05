# tuner_link.py: live data for the Live tab

A small Python program that runs on the laptop in the car. It reads the ECU
through your **Tactrix OpenPort 2.0**, and optionally reads a **wideband** on its
own serial cable. It sends both to the 4B11 Tuner's **Live** tab over
`ws://localhost:8734`. The data never leaves the laptop.

It uses Tactrix's own J2534 driver, the one EcuFlash and EvoScan already use.
You don't replace any driver, and EcuFlash and EvoScan keep working.
**Only one program can hold the cable at a time, so close EvoScan before you start.**

## One-time setup (Windows)

1. Install EcuFlash if it isn't already installed. It installs the Tactrix
   driver (`op20pt32.dll`).
2. Install **32-bit** Python 3 from python.org (*Windows installer (32-bit)*).
   The Tactrix driver is a 32-bit DLL, so 64-bit Python can't load it.
   Check with `py -3-32 --version`.
3. If you use a wideband: `py -3-32 -m pip install pyserial`
4. Copy `tuner_link.py` to the laptop.

## Every session

```bat
py -3-32 tuner_link.py probe
```

With the ignition on, `probe` opens the cable, asks the ECU which OBD2 PIDs it
supports, and prints five samples. If that works:

```bat
py -3-32 tuner_link.py run --wideband COM5 --wideband-format ascii-afr
```

Then open the app, go to **Live**, choose **Car (Tactrix)**, click **Connect**,
and click **Test voice** so the browser allows audio. Stop with Ctrl+C.

The *Save as log* button turns the session into an ordinary log. The Tune,
Power and Dyno tabs then read it the same way they read an EvoScan CSV.

## Wideband

| `--wideband-format` | For | What the serial line carries |
|---|---|---|
| `ascii-afr` (default) | AEM X-Series/UEGO, 14Point7 Spartan, most others | text AFR per line, e.g. `14.7` |
| `ascii-lambda` | controllers set to output lambda | text lambda per line, e.g. `1.00` |
| `innovate` | Innovate LC-1, LC-2, LM-2 | Innovate serial protocol (ISP2), 19200 baud |

Find the COM port in Device Manager under *Ports (COM & LPT)*. If the AFR in
the Live tab doesn't match the gauge, check the format and the baud rate
(`ascii-*` uses 9600). The helper prints the wideband status every 5 s.

## What gets streamed

With no extra options the helper streams standard OBD2 (mode 01): RPM, throttle,
load, coolant, intake air, speed, timing, MAF, fuel trims and baro. OBD2 runs at
about 10–20 samples/s on this ECU, and the coach works with that.

Knock and the target AFR aren't standard OBD2 values. To get them, point the
helper at the EvoScan data-list XML for your car (EvoScan's install folder,
`Data Settings\Mitsubishi*.xml`), and list only the channels you need, because
fewer channels give faster samples:

```bat
py -3-32 tuner_link.py probe --evoscan-xml "C:\Program Files (x86)\EvoScan\Data Settings\Mitsubishi.xml" --channels RPM,KnockSum,TPS
```

**This EvoScan mode is unverified.** It depends on what your ECU answers. Run
`probe` first, compare the values it prints with EvoScan at the same idle, and
only trust them if they match. Without knock data, the coach still calls
*go/lift* and watches AFR, but can't call knock in real time. Check knock
afterwards in the Tune tab from an EvoScan log.

## Without the car

```bash
python3 tuner_link.py simulate ../samples/log-drive-2026.09.02_14.21.59.csv --speed 4
```

`simulate` replays a CSV log as if it were live, using any Python on any OS, so
you can try the Live tab at a desk. The **Replay a log** source in the app does
the same thing without the helper.

## Troubleshooting

- **`This is 64-bit Python`**: run it with `py -3-32`.
- **`No J2534 driver registered`**: install EcuFlash, which brings the Tactrix
  drivers.
- **`PassThruOpen failed`**: another program has the cable. Close EvoScan and
  EcuFlash, then unplug and replug the cable.
- **`ECU did not answer`**: turn the ignition on and seat the cable fully.
- **The Live tab says *Helper disconnected***: the helper isn't running, or it
  uses another port. `--port` goes before the command:
  `tuner_link.py --port 9000 run`.

## Tests

```bash
python3 -m unittest helper/test_tuner_link.py
```
