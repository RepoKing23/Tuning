#!/usr/bin/env python3
"""
tuner_link.py - stream live engine data from a Tactrix OpenPort 2.0 (and an
optional wideband on its own serial cable) to the 4B11 Tuner's Live tab.

It talks to the cable through Tactrix's own J2534 driver - the same one
EcuFlash and EvoScan use - so no driver has to be replaced and both keep
working. Only one program can hold the cable at a time: close EvoScan first.

    python tuner_link.py probe                      # check the cable and the ECU
    python tuner_link.py run                        # standard OBD2 channels
    python tuner_link.py run --wideband COM5 --wideband-format innovate
    python tuner_link.py run --evoscan-xml "C:\\path\\to\\Mitsubishi.xml"
    python tuner_link.py simulate log.csv           # replay a log, no car needed

Needs 32-bit Python on Windows for the cable (the Tactrix driver is a 32-bit
DLL), and `pip install pyserial` for the wideband. Simulate mode runs anywhere.
See README.md next to this file.
"""

import argparse
import ast
import base64
import csv
import ctypes
import hashlib
import json
import math
import operator
import re
import socket
import struct
import sys
import threading
import time
import xml.etree.ElementTree as ET

PORT = 8734

# --- tiny WebSocket server (stdlib only) --------------------------------------

WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'


class Broadcaster:
    """Accepts browser connections on localhost and sends every frame to all of them."""

    def __init__(self, port, hello):
        self.clients = []
        self.lock = threading.Lock()
        self.hello = hello
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        # Localhost only: engine data is nobody else's business.
        self.sock.bind(('127.0.0.1', port))
        self.sock.listen(4)
        threading.Thread(target=self._accept, daemon=True).start()

    def _accept(self):
        while True:
            conn, _ = self.sock.accept()
            threading.Thread(target=self._handshake, args=(conn,), daemon=True).start()

    def _handshake(self, conn):
        try:
            data = b''
            while b'\r\n\r\n' not in data:
                chunk = conn.recv(4096)
                if not chunk:
                    return
                data += chunk
            m = re.search(rb'Sec-WebSocket-Key:\s*(\S+)', data, re.I)
            if not m:
                conn.close()
                return
            accept = base64.b64encode(hashlib.sha1(m.group(1) + WS_MAGIC.encode()).digest()).decode()
            conn.sendall((
                'HTTP/1.1 101 Switching Protocols\r\n'
                'Upgrade: websocket\r\nConnection: Upgrade\r\n'
                'Sec-WebSocket-Accept: %s\r\n\r\n' % accept).encode())
            self._send_one(conn, json.dumps(self.hello()))
            with self.lock:
                self.clients.append(conn)
            log('browser connected')
            # Drain whatever the browser sends; a close frame or EOF ends it.
            while True:
                chunk = conn.recv(1024)
                if not chunk or (chunk[0] & 0x0F) == 0x8:
                    break
        except OSError:
            pass
        finally:
            with self.lock:
                if conn in self.clients:
                    self.clients.remove(conn)
            try:
                conn.close()
            except OSError:
                pass

    @staticmethod
    def _send_one(conn, text):
        payload = text.encode()
        n = len(payload)
        if n < 126:
            header = struct.pack('!BB', 0x81, n)
        elif n < 65536:
            header = struct.pack('!BBH', 0x81, 126, n)
        else:
            header = struct.pack('!BBQ', 0x81, 127, n)
        conn.sendall(header + payload)

    def send(self, obj):
        text = json.dumps(obj, allow_nan=False, default=str)
        with self.lock:
            dead = []
            for c in self.clients:
                try:
                    self._send_one(c, text)
                except OSError:
                    dead.append(c)
            for c in dead:
                self.clients.remove(c)


def log(msg):
    print('[tuner_link] %s' % msg, flush=True)


def finite(v):
    return v if isinstance(v, (int, float)) and math.isfinite(v) else None


# --- J2534 (SAE J2534-1 v04.04) ----------------------------------------------

ISO15765 = 6
FLOW_CONTROL_FILTER = 3
ISO15765_FRAME_PAD = 0x40
TX_MSG_TYPE = 0x01
START_OF_MESSAGE = 0x02
CLEAR_RX_BUFFER = 0x08
ERR_BUFFER_EMPTY = 0x10
ERR_TIMEOUT = 0x09


class PASSTHRU_MSG(ctypes.Structure):
    _fields_ = [
        ('ProtocolID', ctypes.c_ulong),
        ('RxStatus', ctypes.c_ulong),
        ('TxFlags', ctypes.c_ulong),
        ('Timestamp', ctypes.c_ulong),
        ('DataSize', ctypes.c_ulong),
        ('ExtraDataIndex', ctypes.c_ulong),
        ('Data', ctypes.c_ubyte * 4128),
    ]


def find_j2534_dll():
    """The DLL every J2534 tool finds the same way: the PassThruSupport registry key."""
    import winreg  # Windows only
    found = []
    for root in (r'SOFTWARE\PassThruSupport.04.04', r'SOFTWARE\WOW6432Node\PassThruSupport.04.04'):
        try:
            key = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, root)
        except OSError:
            continue
        i = 0
        while True:
            try:
                sub = winreg.EnumKey(key, i)
            except OSError:
                break
            i += 1
            try:
                k = winreg.OpenKey(key, sub)
                lib, _ = winreg.QueryValueEx(k, 'FunctionLibrary')
                name, _ = winreg.QueryValueEx(k, 'Name')
                found.append((name, lib))
            except OSError:
                pass
    tactrix = [f for f in found if 'openport' in f[0].lower() or 'tactrix' in f[0].lower()]
    return (tactrix or found or [(None, None)])[0]


class J2534Link:
    """ISO-TP (ISO 15765) request/response with the ECU on 0x7E0/0x7E8 at 500 kbit/s."""

    def __init__(self, tx_id=0x7E0, rx_id=0x7E8):
        if sys.platform != 'win32':
            raise RuntimeError('The cable needs Windows and the Tactrix driver. Use "simulate" elsewhere.')
        if struct.calcsize('P') != 4:
            raise RuntimeError(
                'This is 64-bit Python, but the Tactrix J2534 driver is a 32-bit DLL. '
                'Install 32-bit Python 3 ("Windows installer (32-bit)") and run this with it.')
        name, lib = find_j2534_dll()
        if not lib:
            raise RuntimeError('No J2534 driver registered. Install the Tactrix OpenPort 2.0 drivers (they come with EcuFlash).')
        log('J2534 driver: %s (%s)' % (name, lib))
        self.dll = ctypes.WinDLL(lib)
        self.tx_id, self.rx_id = tx_id, rx_id
        self.device = ctypes.c_ulong()
        self.channel = ctypes.c_ulong()
        self._check(self.dll.PassThruOpen(None, ctypes.byref(self.device)), 'PassThruOpen (is EvoScan or EcuFlash still holding the cable?)')
        self._check(self.dll.PassThruConnect(self.device, ISO15765, 0, 500000, ctypes.byref(self.channel)), 'PassThruConnect')
        mask, pattern, flow = self._msg(b'\xff\xff\xff\xff'), self._msg(self._id(rx_id)), self._msg(self._id(tx_id))
        fid = ctypes.c_ulong()
        self._check(self.dll.PassThruStartMsgFilter(
            self.channel, FLOW_CONTROL_FILTER, ctypes.byref(mask), ctypes.byref(pattern),
            ctypes.byref(flow), ctypes.byref(fid)), 'PassThruStartMsgFilter')
        self.dll.PassThruIoctl(self.channel, CLEAR_RX_BUFFER, None, None)

    @staticmethod
    def _id(can_id):
        return struct.pack('>I', can_id)

    @staticmethod
    def _msg(data):
        m = PASSTHRU_MSG()
        m.ProtocolID = ISO15765
        m.TxFlags = ISO15765_FRAME_PAD
        m.DataSize = len(data)
        ctypes.memmove(m.Data, data, len(data))
        return m

    def _check(self, rc, what):
        if rc != 0:
            buf = ctypes.create_string_buffer(256)
            try:
                self.dll.PassThruGetLastError(buf)
            except Exception:
                pass
            raise RuntimeError('%s failed (code %d): %s' % (what, rc, buf.value.decode(errors='replace')))

    def request(self, payload, timeout_ms=150):
        """Send one ISO-TP request, return the response payload (without CAN ID) or None."""
        msg = self._msg(self._id(self.tx_id) + bytes(payload))
        n = ctypes.c_ulong(1)
        self._check(self.dll.PassThruWriteMsgs(self.channel, ctypes.byref(msg), ctypes.byref(n), 100), 'PassThruWriteMsgs')
        deadline = time.time() + timeout_ms / 1000.0
        while time.time() < deadline:
            rx = PASSTHRU_MSG()
            n = ctypes.c_ulong(1)
            rc = self.dll.PassThruReadMsgs(self.channel, ctypes.byref(rx), ctypes.byref(n), 20)
            if rc not in (0, ERR_BUFFER_EMPTY, ERR_TIMEOUT) or n.value == 0:
                continue
            if rx.RxStatus & (TX_MSG_TYPE | START_OF_MESSAGE) or rx.DataSize <= 4:
                continue  # echoes and first-frame notices carry no data
            data = bytes(rx.Data[:rx.DataSize])
            if struct.unpack('>I', data[:4])[0] != self.rx_id:
                continue
            body = data[4:]
            if body[:1] == b'\x7f' and len(body) >= 3 and body[2] == 0x78:
                deadline = time.time() + 1.0  # "response pending": the ECU wants longer
                continue
            return body
        return None

    def close(self):
        try:
            self.dll.PassThruDisconnect(self.channel)
            self.dll.PassThruClose(self.device)
        except Exception:
            pass


# --- standard OBD2 (SAE J1979 mode 01) ----------------------------------------

# pid: (channel name, data bytes, decode)
OBD_PIDS = {
    0x04: ('CalcLoad', 1, lambda d: d[0] * 100.0 / 255),
    0x05: ('Cooltemp', 1, lambda d: d[0] - 40.0),
    0x06: ('STFT', 1, lambda d: (d[0] - 128) * 100.0 / 128),
    0x07: ('LTFT', 1, lambda d: (d[0] - 128) * 100.0 / 128),
    0x0C: ('RPM', 2, lambda d: (d[0] * 256 + d[1]) / 4.0),
    0x0D: ('Speed', 1, lambda d: float(d[0])),
    0x0E: ('TimingAdv', 1, lambda d: d[0] / 2.0 - 64),
    0x0F: ('IAT', 1, lambda d: d[0] - 40.0),
    0x10: ('Airflow', 2, lambda d: (d[0] * 256 + d[1]) / 100.0),
    0x11: ('TPS', 1, lambda d: d[0] * 100.0 / 255),
    0x33: ('Baro', 1, lambda d: float(d[0])),
    # Commanded equivalence ratio: the ECU's target, as lambda.
    0x44: ('Target_AFR', 2, lambda d: (d[0] * 256 + d[1]) * 2.0 / 65536 * 14.7),
}
# Fast-changing first; slow ones (temperatures, baro) every few cycles.
FAST = [0x0C, 0x11, 0x0D, 0x0E, 0x04, 0x44]
SLOW = [0x05, 0x0F, 0x10, 0x06, 0x07, 0x33]


class ObdPoller:
    def __init__(self, link):
        self.link = link
        self.supported = self._supported()
        self.fast = [p for p in FAST if p in self.supported]
        self.slow = [p for p in SLOW if p in self.supported]
        self.cycle = 0

    def _supported(self):
        sup = set()
        for base in (0x00, 0x20, 0x40):
            r = self.link.request([0x01, base])
            if not r or r[0] != 0x41 or len(r) < 6:
                break
            bits = struct.unpack('>I', r[2:6])[0]
            for i in range(32):
                if bits & (1 << (31 - i)):
                    sup.add(base + i + 1)
            if not bits & 1:
                break
        return sup

    def channels(self):
        return [OBD_PIDS[p][0] for p in self.fast + self.slow]

    def _ask(self, pids, values):
        # Up to six PIDs per request on CAN; the reply lists each pid then its bytes.
        r = self.link.request([0x01] + pids)
        if not r or r[0] != 0x41:
            return
        i = 1
        while i < len(r):
            pid = r[i]
            if pid not in OBD_PIDS:
                break
            name, n, dec = OBD_PIDS[pid]
            if i + 1 + n > len(r):
                break
            values[name] = dec(r[i + 1:i + 1 + n])
            i += 1 + n

    def poll(self):
        values = {}
        self._ask(self.fast[:6], values)
        if self.slow and self.cycle % 5 == 0:
            self._ask(self.slow[:6], values)
        self.cycle += 1
        return values


# --- EvoScan data items -------------------------------------------------------

_OPS = {
    ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul,
    ast.Div: operator.truediv, ast.Pow: operator.pow, ast.USub: operator.neg, ast.UAdd: operator.pos,
}


def compile_eval(expr):
    """A safe evaluator for EvoScan's Eval strings: numbers, x, + - * / ^ and parentheses."""
    tree = ast.parse(expr.replace('^', '**'), mode='eval')

    def ev(node, x):
        if isinstance(node, ast.Expression):
            return ev(node.body, x)
        if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)):
            return float(node.value)
        if isinstance(node, ast.Name) and node.id.lower() == 'x':
            return float(x)
        if isinstance(node, ast.BinOp) and type(node.op) in _OPS:
            return _OPS[type(node.op)](ev(node.left, x), ev(node.right, x))
        if isinstance(node, ast.UnaryOp) and type(node.op) in _OPS:
            return _OPS[type(node.op)](ev(node.operand, x))
        raise ValueError('unsupported expression: %s' % expr)

    ev(tree, 1.0)  # fail now, not mid-pull
    return lambda x: ev(tree, x)


def load_evoscan_items(path, wanted):
    """
    Read EvoScan's data list. Each item's RequestID is sent as the request
    payload, and ResponseBytes of the reply (after the echoed request) go
    through Eval. UNVERIFIED against a real EvoScan file: run `probe` with
    --evoscan-xml and compare every value with EvoScan before trusting it.
    """
    items = []
    for el in ET.parse(path).getroot().iter():
        a = {k.lower(): v for k, v in el.attrib.items()}
        rid = a.get('requestid', '').replace(' ', '')
        name = a.get('logreference') or a.get('display')
        if not rid or not name or not re.fullmatch(r'[0-9A-Fa-f]+', rid) or len(rid) % 2:
            continue
        if wanted and name not in wanted:
            continue
        try:
            fn = compile_eval(a.get('eval') or 'x')
        except Exception as e:
            log('skipping %s: %s' % (name, e))
            continue
        items.append({'name': name, 'req': bytes.fromhex(rid), 'bytes': int(a.get('responsebytes') or 1), 'eval': fn})
    return items


class EvoScanPoller:
    def __init__(self, link, items):
        self.link, self.items = link, items

    def channels(self):
        return [i['name'] for i in self.items]

    def poll(self):
        values = {}
        for it in self.items:
            r = self.link.request(it['req'])
            if not r or r[0] != it['req'][0] + 0x40:
                continue
            # Mode 0x23 (read memory) replies without echoing the address.
            skip = 1 if it['req'][0] == 0x23 else len(it['req'])
            data = r[skip:skip + it['bytes']]
            if len(data) < it['bytes']:
                continue
            raw = int.from_bytes(data, 'big')
            try:
                values[it['name']] = it['eval'](raw)
            except Exception:
                pass
        return values


# --- wideband on its own serial cable -----------------------------------------

class Wideband:
    """Latest AFR from the wideband's serial output, read on its own thread."""

    def __init__(self, port, fmt):
        try:
            import serial  # pyserial
        except ImportError:
            raise RuntimeError('The wideband needs pyserial: run  pip install pyserial')
        baud = 19200 if fmt == 'innovate' else 9600
        self.ser = serial.Serial(port, baud, timeout=0.2)
        self.fmt = fmt
        self.afr = float('nan')
        self.stamp = 0.0
        self.status = 'waiting for data'
        threading.Thread(target=self._loop, daemon=True).start()

    def _loop(self):
        buf = bytearray()
        while True:
            chunk = self.ser.read(256)
            if not chunk:
                continue
            buf += chunk
            if self.fmt == 'innovate':
                buf = self._innovate(buf)
            else:
                *lines, rest = re.split(rb'[\r\n]+', bytes(buf))
                buf = bytearray(rest)
                for line in lines:
                    m = re.search(rb'-?\d+(\.\d+)?', line)
                    if not m:
                        continue
                    v = float(m.group())
                    self._set(v * 14.7 if self.fmt == 'ascii-lambda' else v)

    def _set(self, afr):
        self.afr, self.stamp, self.status = afr, time.time(), 'ok'

    def _innovate(self, buf):
        # Innovate ISP2: header word 1R1S001L7 1L6..L0, then for an LC-1/LC-2
        # 010FFF1A7 0A6..A0 and 00L12..L7 0L6..L0. Lambda = (L + 500) / 1000.
        while len(buf) >= 6:
            if (buf[0] & 0xAE) != 0xA2 or not (buf[1] & 0x80):
                del buf[0]
                continue
            words = ((buf[0] & 1) << 7) | (buf[1] & 0x7F)
            if len(buf) < 2 + 2 * words:
                break
            w0h, w0l, w1h, w1l = buf[2], buf[3], buf[4], buf[5]
            if (w0h & 0xE2) == 0x42:
                func = (w0h >> 2) & 7
                af = ((w0h & 1) << 7) | (w0l & 0x7F)
                lam = ((((w1h & 0x3F) << 7) | (w1l & 0x7F)) + 500) / 1000.0
                if func == 0:
                    self._set(lam * af / 10.0)
                elif func == 1:
                    self._set(99.9)  # free-air O2: off the lean end
                else:
                    self.afr, self.status = float('nan'), ['ok', 'O2', 'calibrating', 'needs calibration',
                                                          'warming up', 'heater calibration', 'error', '?'][func]
            del buf[:2 + 2 * words]
        return buf

    def value(self):
        # A reading older than a second is not a reading.
        return self.afr if time.time() - self.stamp < 1.0 else float('nan')


# --- modes --------------------------------------------------------------------

def make_poller(args, link):
    if args.evoscan_xml:
        wanted = set(args.channels.split(',')) if args.channels else None
        items = load_evoscan_items(args.evoscan_xml, wanted)
        log('%d EvoScan item(s) loaded: %s' % (len(items), ', '.join(i['name'] for i in items)))
        if items:
            return EvoScanPoller(link, items), 'EvoScan items'
    return ObdPoller(link), 'standard OBD2'


def cmd_probe(args):
    log('Python %s, %d-bit' % (sys.version.split()[0], struct.calcsize('P') * 8))
    link = J2534Link()
    log('cable opened and CAN connected at 500 kbit/s')
    try:
        r = link.request([0x01, 0x00])
        if not r:
            log('ECU did not answer an OBD2 request. Ignition on? Cable fully seated?')
            return 1
        log('ECU answered: %s' % r.hex(' '))
        obd = ObdPoller(link)
        log('supported OBD2 PIDs: %s' % ', '.join('%02X' % p for p in sorted(obd.supported)))
        log('will stream: %s' % ', '.join(obd.channels()))
        for _ in range(5):
            log('sample: %s' % {k: round(v, 2) for k, v in obd.poll().items()})
            time.sleep(0.2)
        if args.evoscan_xml:
            ep = EvoScanPoller(link, load_evoscan_items(args.evoscan_xml, set(args.channels.split(',')) if args.channels else None))
            for it in ep.items:
                r = link.request(it['req'])
                log('%-14s request %s -> %s' % (it['name'], it['req'].hex(), r.hex(' ') if r else 'no answer'))
            log('EvoScan values: %s' % {k: round(v, 3) for k, v in ep.poll().items()})
            log('Compare these with EvoScan on the same idle before trusting them.')
    finally:
        link.close()
    return 0


def cmd_run(args):
    link = J2534Link()
    poller, kind = make_poller(args, link)
    wb = Wideband(args.wideband, args.wideband_format) if args.wideband else None
    channels = poller.channels() + (['WideBandAF'] if wb else [])
    source = 'Tactrix OpenPort 2.0 · %s%s' % (kind, ' + wideband on %s' % args.wideband if wb else '')
    hub = Broadcaster(args.port, lambda: {'type': 'hello', 'channels': channels, 'source': source})
    log('streaming %s on ws://localhost:%d - open the Live tab and press Connect' % (', '.join(channels), args.port))
    t0 = time.time()
    n, last_report = 0, t0
    try:
        while True:
            values = poller.poll()
            if wb:
                values['WideBandAF'] = wb.value()
            if values:
                hub.send({'type': 'sample', 't': round(time.time() - t0, 3),
                          'values': {k: finite(v) for k, v in values.items()}})
                n += 1
            if time.time() - last_report > 5:
                log('%.1f samples/s%s' % (n / (time.time() - last_report), ', wideband %s' % wb.status if wb else ''))
                n, last_report = 0, time.time()
    except KeyboardInterrupt:
        pass
    finally:
        link.close()
    return 0


def cmd_simulate(args):
    with open(args.csv, newline='') as f:
        rows = list(csv.DictReader(f))
    skip = {'LogID', 'LogEntryDate', 'LogEntryTime', 'LogEntrySeconds', 'LogNotes', 'Custom'}
    channels = [c for c in rows[0].keys() if c and c not in skip]
    hub = Broadcaster(args.port, lambda: {'type': 'hello', 'channels': channels, 'source': 'Simulator · %s' % args.csv})
    log('simulating %d rows on ws://localhost:%d' % (len(rows), args.port))
    while not hub.clients:
        time.sleep(0.1)
    t_first = float(rows[0].get('LogEntrySeconds') or 0)
    start = time.time()
    for i, row in enumerate(rows):
        t = float(row.get('LogEntrySeconds') or i * 0.2) - t_first
        wait = t / args.speed - (time.time() - start)
        if wait > 0:
            time.sleep(wait)
        values = {}
        for c in channels:
            try:
                values[c] = finite(float(row[c]))
            except (TypeError, ValueError):
                values[c] = None
        hub.send({'type': 'sample', 't': round(t, 3), 'values': values})
    hub.send({'type': 'status', 'message': 'simulation finished'})
    time.sleep(0.5)
    return 0


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--port', type=int, default=PORT)
    sub = p.add_subparsers(dest='cmd', required=True)
    for name in ('probe', 'run'):
        s = sub.add_parser(name)
        s.add_argument('--evoscan-xml', help="EvoScan data-list XML for your car; without it, standard OBD2 is used")
        s.add_argument('--channels', help='comma-separated EvoScan LogReference names to poll (fewer = faster)')
        if name == 'run':
            s.add_argument('--wideband', help='serial port of the wideband, e.g. COM5')
            s.add_argument('--wideband-format', default='ascii-afr',
                           choices=['ascii-afr', 'ascii-lambda', 'innovate'],
                           help='ascii-afr: AEM, 14Point7 and most others; innovate: LC-1/LC-2/LM-2')
    s = sub.add_parser('simulate')
    s.add_argument('csv')
    s.add_argument('--speed', type=float, default=1.0)
    args = p.parse_args(argv)
    try:
        return {'probe': cmd_probe, 'run': cmd_run, 'simulate': cmd_simulate}[args.cmd](args)
    except RuntimeError as e:
        log('ERROR: %s' % e)
        return 2


if __name__ == '__main__':
    sys.exit(main())
