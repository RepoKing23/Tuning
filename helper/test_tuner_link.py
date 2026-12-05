"""Tests for the parts of tuner_link.py that do not need a car: python -m unittest helper/test_tuner_link.py"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(__file__))
import tuner_link as tl  # noqa: E402


class FakeLink:
    """Answers OBD2 requests the way a CAN ECU does."""

    def __init__(self):
        self.sent = []

    def request(self, payload):
        payload = list(payload)
        self.sent.append(payload)
        if payload == [0x01, 0x00]:
            # Supports 04 05 06 07 0C 0D 0E 0F 10 11, and 20 (next block).
            bits = 0
            for pid in (0x04, 0x05, 0x06, 0x07, 0x0C, 0x0D, 0x0E, 0x0F, 0x10, 0x11, 0x20):
                bits |= 1 << (32 - pid)
            return bytes([0x41, 0x00]) + bits.to_bytes(4, 'big')
        if payload == [0x01, 0x20]:
            bits = (1 << (32 - (0x33 - 0x20))) | 1
            return bytes([0x41, 0x20]) + bits.to_bytes(4, 'big')
        if payload == [0x01, 0x40]:
            bits = 1 << (32 - (0x44 - 0x40))
            return bytes([0x41, 0x40]) + bits.to_bytes(4, 'big')
        data = {0x0C: [0x36, 0xB0], 0x11: [204], 0x0D: [100], 0x0E: [168], 0x04: [200],
                0x44: [0x80, 0x00], 0x05: [128], 0x0F: [70], 0x10: [0x27, 0x10], 0x06: [130],
                0x07: [126], 0x33: [101]}
        out = [0x41]
        for pid in payload[1:]:
            out += [pid] + data[pid]
        return bytes(out)


class Obd(unittest.TestCase):
    def test_supported_and_decoded(self):
        poller = tl.ObdPoller(FakeLink())
        self.assertIn(0x44, poller.supported)
        v = poller.poll()
        self.assertAlmostEqual(v['RPM'], 3500)          # 0x36B0 / 4
        self.assertAlmostEqual(v['TPS'], 80, places=0)  # 204 / 255
        self.assertAlmostEqual(v['TimingAdv'], 20)      # 168/2 - 64
        self.assertAlmostEqual(v['Target_AFR'], 14.7)   # 0x8000 = lambda 1.0
        self.assertAlmostEqual(v['Cooltemp'], 88)
        self.assertAlmostEqual(v['Baro'], 101)
        self.assertAlmostEqual(v['Airflow'], 100)

    def test_slow_channels_less_often(self):
        poller = tl.ObdPoller(FakeLink())
        seen = [('Cooltemp' in poller.poll()) for _ in range(10)]
        self.assertEqual(sum(seen), 2)


class Eval(unittest.TestCase):
    def test_expressions(self):
        self.assertAlmostEqual(tl.compile_eval('x*31.25')(100), 3125)
        self.assertAlmostEqual(tl.compile_eval('(x-128)/2')(160), 16)
        self.assertAlmostEqual(tl.compile_eval('x^2')(3), 9)

    def test_rejects_code(self):
        for bad in ('__import__("os")', 'x.real', 'open("f")'):
            with self.assertRaises(Exception):
                tl.compile_eval(bad)


class Innovate(unittest.TestCase):
    def packet(self, func, lam_raw, af=147):
        header = [0xB2, 0x82]  # 1 0 1 1 0 0 1 0 | 1 0000010  -> 2 words
        w0h = 0x42 | (func << 2) | (af >> 7)
        w0l = af & 0x7F
        w1h = (lam_raw >> 7) & 0x3F
        w1l = lam_raw & 0x7F
        return bytearray(header + [w0h, w0l, w1h, w1l])

    def wb(self):
        w = tl.Wideband.__new__(tl.Wideband)
        w.afr, w.stamp, w.status = float('nan'), 0.0, ''
        return w

    def test_lambda_to_afr(self):
        w = self.wb()
        rest = w._innovate(bytearray(b'\x00\x13') + self.packet(0, 350))  # junk first
        self.assertEqual(len(rest), 0)
        self.assertAlmostEqual(w.afr, 0.85 * 14.7, places=3)

    def test_warming_up_is_not_a_reading(self):
        w = self.wb()
        w._innovate(self.packet(4, 350))
        self.assertNotEqual(w.afr, w.afr)  # NaN
        self.assertEqual(w.status, 'warming up')


if __name__ == '__main__':
    unittest.main()
