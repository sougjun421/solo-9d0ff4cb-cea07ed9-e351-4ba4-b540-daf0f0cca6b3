"""扩容与索引选帧回归测试：

* IndexedMinHeap 的 push/pop_min/discard/peak 语义；
* 单批 20,000 帧上限（20000 可解析、20001 拒绝）；
* 新索引引擎与 scripts/legacy_simcore.py 旧全量扫描算法在随机/边界批次上
  的逐帧精确等价（Fraction 时刻、抢占关系、占槽序列）。

运行：python -m unittest discover -s tests -v
"""
import importlib.util
import random
import sys
import unittest
from fractions import Fraction as F
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import simcore as s  # noqa: E402


def _load_legacy():
    spec = importlib.util.spec_from_file_location(
        "legacy_simcore_test", ROOT / "scripts" / "legacy_simcore.py")
    mod = importlib.util.module_from_spec(spec)  # type: ignore[arg-type]
    sys.modules["legacy_simcore_test"] = mod
    spec.loader.exec_module(mod)  # type: ignore[union-attr]
    return mod


legacy = _load_legacy()


class TestIndexedHeap(unittest.TestCase):
    def test_push_pop_min_order_and_peak(self):
        h = s.IndexedMinHeap()
        h.push((F(3), "c"), "c")
        h.push((F(1), "a"), "a")
        h.push((F(2), "b"), "b")
        self.assertEqual(h.peak, 3)
        self.assertEqual(h.pop_min()[1], "a")
        self.assertEqual(h.pop_min()[1], "b")
        self.assertEqual(h.pop_min()[1], "c")
        self.assertEqual(len(h), 0)
        self.assertIsNone(h.peek())

    def test_discard_arbitrary_position(self):
        h = s.IndexedMinHeap()
        for i, fid in enumerate(["a", "b", "c", "d", "e"]):
            h.push((F(i + 1), fid), fid)  # 键与 fid 同序
        h.discard("c")  # 删中间
        self.assertNotIn("c", h)
        self.assertEqual(len(h), 4)
        order = [h.pop_min()[1] for _ in range(4)]
        self.assertEqual(order, ["a", "b", "d", "e"])

    def test_discard_root_and_last(self):
        h = s.IndexedMinHeap()
        h.push((F(2), "a"), "a")
        h.push((F(1), "b"), "b")
        h.discard("b")  # 删堆顶
        self.assertEqual(h.pop_min()[1], "a")
        h.push((F(1), "x"), "x")
        h.discard("x")  # 删唯一/末尾
        self.assertEqual(len(h), 0)
        h.discard("missing")  # 幂等
        self.assertEqual(len(h), 0)

    def test_space_tracks_members_not_history(self):
        h = s.IndexedMinHeap()
        # 先全部入堆：并发成员峰值 500
        for i in range(500):
            h.push((F(i), f"f{i}"), f"f{i}")
        self.assertEqual(len(h), 500)
        self.assertEqual(h.peak, 500)
        # 再删除偶数键：当前堆长回到 250（空间随当前成员数），peak 保留历史最大
        for i in range(0, 500, 2):
            h.discard(f"f{i}")
        self.assertEqual(len(h), 250)
        self.assertEqual(h.peak, 500)
        remaining = [h.pop_min()[1] for _ in range(250)]
        self.assertEqual(remaining, [f"f{i}" for i in range(1, 500, 2)])


class TestBatchLimit20k(unittest.TestCase):
    def _payload(self, n):
        return {
            "rates": {"a": "100", "b": "100", "e": "100"},
            "slots": 4, "policy": "drop_new",
            # 同口间隔 0.2ms > 1500B@100M 接收时长 0.12ms
            "frames": [
                {"port": "A", "t_ms": f"{i * 20}/100", "length": 64, "crc": True}
                for i in range(n)
            ],
        }

    def test_20000_accepted(self):
        cfg, specs = s.parse_payload(self._payload(s.MAX_FRAMES))
        self.assertEqual(len(specs), 20000)
        self.assertEqual(cfg.slots, 4)

    def test_20001_rejected_with_clear_message(self):
        with self.assertRaises(s.SimError) as cm:
            s.parse_payload(self._payload(s.MAX_FRAMES + 1))
        self.assertIn("20,000", str(cm.exception))


class TestEquivalenceWithLegacy(unittest.TestCase):
    """对拍旧算法：小规模随机/边界批次必须逐帧精确一致。"""

    def _gen(self, rng, n):
        frames = []
        prev_end = {0: None, 1: None}
        for i in range(n):
            port = rng.choice([0, 0, 1, 1])
            rate = F("100")
            length = rng.choice([14, 64, 512, 1200, 1500])
            rx_dur = F(length * 8) / (rate * 1000)
            pe = prev_end[port]
            if pe is None:
                t = F(rng.randint(0, 2000), 1000)
            else:
                t = pe + rng.choice([F(0), F(1, 100000), F(1, 1000), rx_dur])
            frames.append({"port": "A" if port == 0 else "B",
                           "t_ms": f"{t.numerator}/{t.denominator}",
                           "length": length, "crc": rng.random() > 0.2})
            prev_end[port] = t + rx_dur
        return {"rates": {"a": "100", "b": "100", "e": rng.choice(["10", "100", "1000"])},
                "slots": rng.choice([1, 2, 4, 8, 32]),
                "policy": rng.choice(["drop_new", "evict_old"]),
                "frames": frames}

    def test_random_cases_match_legacy_exactly(self):
        rng = random.Random(424242)
        for case in range(24):
            payload = self._gen(rng, rng.randint(1, 120))
            cfg, specs = s.parse_payload(payload)
            for mode in (s.MODE_CUT, s.MODE_SAF):
                old = legacy.simulate(specs, cfg, mode)
                new = s.simulate(specs, cfg, mode)
                self.assertEqual(
                    [(t, c) for t, c in old["occupancy"]],
                    [(t, c) for t, c in new["occupancy"]],
                    msg=f"case {case} {mode} occupancy")
                of = {f.fid: f for f in old["frames"]}
                nf = {f.fid: f for f in new["frames"]}
                self.assertEqual(set(of), set(nf))
                for fid in of:
                    a, b = of[fid], nf[fid]
                    for field in ("result", "dropped", "tx_start", "tx_end",
                                  "tx_duration", "drop_time", "release_time",
                                  "victim_of", "crc_known"):
                        self.assertEqual(getattr(a, field), getattr(b, field),
                                         msg=f"case {case} {mode} {fid}.{field}")

    def test_sustained_shape_2000_index_peaks_bounded(self):
        # 持续抢占形状 n=2000：索引峰值不得超过槽数
        payload = {
            "rates": {"a": "100", "b": "100", "e": "10"}, "slots": 4,
            "policy": "evict_old",
            "frames": (
                [{"port": "A", "t_ms": f"{14 * i}/100", "length": 1500, "crc": i % 97 != 0}
                 for i in range(1000)] +
                [{"port": "B", "t_ms": f"{7 + 14 * i}/100", "length": 1500, "crc": i % 89 != 0}
                 for i in range(1000)]),
        }
        cfg, specs = s.parse_payload(payload)
        sim = s.simulate(specs, cfg, s.MODE_CUT)
        self.assertEqual(len(specs), 2000)
        self.assertLessEqual(sim["index_peak"]["evict"], cfg.slots)
        self.assertLessEqual(sim["index_peak"]["ready"], cfg.slots)
        self.assertEqual(sim["peak_slots"], cfg.slots)


if __name__ == "__main__":
    unittest.main(verbosity=2)
