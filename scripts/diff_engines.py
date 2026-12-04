#!/usr/bin/env python3
"""新旧引擎等价性核对：把优化后的 simcore（索引堆选帧）与基线快照
scripts/legacy_simcore.py（原始全量扫描算法）在同一批输入上逐模式对比。

对比两层：
1. 仿真内部状态（Frame 的全部 Fraction 时刻/状态、occupancy 精确分数序列）；
2. 序列化结果（逐帧行 + 汇总，按旧引擎输出为基准做子集深比较，
   新引擎汇总多出的 index_peak_* / engine_elapsed_ms 不参与等价判定）。

用法：
    python3 scripts/diff_engines.py            # 随机 + 边界 + 样例，约百组
    python3 scripts/diff_engines.py --medium    # 追加 n<=2000 的压力形状对照
退出码 0 表示全部一致。
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import random
import sys
from fractions import Fraction as F
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import simcore as new  # noqa: E402

# 以独立模块名加载基线快照（文件本身是改动前 simcore.py 的逐字副本）
_spec = importlib.util.spec_from_file_location(
    "legacy_simcore", Path(__file__).resolve().parent / "legacy_simcore.py"
)
legacy = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
sys.modules["legacy_simcore"] = legacy  # dataclass 解析注解时需要能在 sys.modules 找到
_spec.loader.exec_module(legacy)  # type: ignore[union-attr]

CHECKS: list[tuple[str, bool, str]] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    CHECKS.append((name, bool(ok), detail))
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}" + (f" —— {detail}" if detail else ""))


# --------------------------------------------------------------------------- #
# 随机合法批次生成（保证同口接收时段不重叠；刻意制造跨口同刻簇）
# --------------------------------------------------------------------------- #

RATE_CHOICES = ["1", "10", "50", "100", "1000", "100.5", "0.1"]
LENGTH_CHOICES = [14, 64, 100, 512, 1200, 1500, 9000]


def _rate_frac(s: str) -> F:
    return F(str(s).strip())


def gen_payload(rng: random.Random, n: int, *, dense: bool = False,
                sparse: bool = False) -> dict[str, Any]:
    ra = rng.choice(["100", "100", "100", "10", "1000"])
    rb = rng.choice(["100", "100", "100", "10", "1000"])
    re = rng.choice(["100", "10", "1000", "1", "100"])
    slots = rng.choice([1, 2, 3, 4, 8, 16, 64, 200])
    policy = rng.choice(["drop_new", "evict_old"])
    frames: list[dict[str, Any]] = []

    prev_rx_end: dict[int, F | None] = {0: None, 1: None}
    # 记录已用时刻，便于制造跨口同刻
    used_times: list[str] = []

    for i in range(n):
        port = rng.choice([0, 0, 1, 1])
        rate = _rate_frac(ra if port == 0 else rb)
        if dense:
            length = rng.choice([1500, 1500, 1200, 64])
        elif sparse:
            length = rng.choice([64, 100, 1500])
        else:
            length = rng.choice(LENGTH_CHOICES) if rng.random() < 0.7 else rng.randint(14, 2000)
        rx_dur = F(length * 8) / (rate * 1000)

        prev_end = prev_rx_end[port]
        if prev_end is None:
            if sparse:
                t = F(rng.randint(0, 100), 1)          # 0..100 ms 起步
            elif dense:
                t = F(rng.randint(0, 50), 1000)        # 0..0.05 ms
            else:
                t = F(rng.randint(0, 2000), 1000)      # 0..2 ms
        else:
            if sparse:
                gap = F(rng.randint(5, 50), 1)         # 5..50 ms 稀疏间隔
            elif dense:
                # 紧贴接收结束（含边界相等），持续制造槽满/抢占
                gap = rng.choice([F(0), F(1, 10000), F(1, 1000), rx_dur * rng.randint(0, 2) // 4])
            else:
                gap = rng.choice([
                    F(0), F(1, 100000), F(1, 1000), F(1, 100),
                    rx_dur, rx_dur + F(1, 1000), F(rng.randint(1, 500), 1000),
                ])
            t = prev_end + gap

        # 约 12% 概率让本帧时刻与某条已生成帧同刻（仅当对本口仍满足不重叠；
        # 跨口同刻不受限制，同口相等/靠后由上面的 prev_end 条件保证）
        if used_times and rng.random() < 0.12:
            prev_end_for_check = prev_rx_end[port]
            candidates = [F(s) for s in used_times
                          if prev_end_for_check is None or F(s) >= prev_end_for_check]
            if candidates:
                t = rng.choice(candidates)

        t_str = f"{t.numerator}/{t.denominator}" if t.denominator != 1 else str(t.numerator)
        used_times.append(t_str)
        crc = rng.random() > 0.15
        frames.append({
            "port": "A" if port == 0 else "B",
            "t_ms": t_str,
            "length": length,
            "crc": crc,
        })
        prev_rx_end[port] = t + rx_dur

    return {
        "rates": {"a": ra, "b": rb, "e": re},
        "slots": slots,
        "policy": policy,
        "frames": frames,
    }


# --------------------------------------------------------------------------- #
# 逐层比较
# --------------------------------------------------------------------------- #

FRAME_FIELDS = [
    "admitted", "dropped", "result", "drop_kind", "drop_reason",
    "drop_time", "victim_of", "crc_known", "tx_start", "tx_end",
    "tx_duration", "release_time",
]


def compare_sim_exact(lsim: dict, nsim: dict, tag: str) -> list[str]:
    diffs: list[str] = []
    if lsim["peak_slots"] != nsim["peak_slots"]:
        diffs.append(f"{tag}: peak_slots {lsim['peak_slots']} != {nsim['peak_slots']}")
    lo = [(t, c) for t, c in lsim["occupancy"]]
    no = [(t, c) for t, c in nsim["occupancy"]]
    if lo != no:
        diffs.append(f"{tag}: occupancy 序列不一致（len {len(lo)} vs {len(no)}）")
        for i, (a, b) in enumerate(zip(lo, no)):
            if a != b:
                diffs.append(f"   occupancy[{i}] legacy={a} new={b}")
                break
        if len(lo) != len(no):
            diffs.append(f"  尾部 legacy={lo[len(no):][:3]} new={no[len(lo):][:3]}")
    lf = {f.fid: f for f in lsim["frames"]}
    nf = {f.fid: f for f in nsim["frames"]}
    if set(lf) != set(nf):
        diffs.append(f"{tag}: 帧集合不同")
        return diffs
    for fid in lf:
        a, b = lf[fid], nf[fid]
        for field in FRAME_FIELDS:
            va, vb = getattr(a, field), getattr(b, field)
            if va != vb:
                diffs.append(f"{tag} 帧 {fid}.{field}: legacy={va!r} new={vb!r}")
                if len(diffs) > 8:
                    return diffs
    return diffs


def compare_serialized(lo: dict, no: dict, tag: str) -> list[str]:
    diffs: list[str] = []
    lframes = {f["fid"]: f for f in lo["frames"]}
    nframes = {f["fid"]: f for f in no["frames"]}
    if set(lframes) != set(nframes):
        diffs.append(f"{tag}: 序列化帧集合不同")
        return diffs
    for fid, row_a in lframes.items():
        row_b = nframes[fid]
        for k, v in row_a.items():
            if row_b.get(k) != v:
                diffs.append(f"{tag} 行 {fid}.{k}: legacy={v!r} new={row_b.get(k)!r}")
                if len(diffs) > 8:
                    return diffs
    for k, v in lo["summary"].items():
        if no["summary"].get(k) != v:
            diffs.append(f"{tag} summary.{k}: legacy={v!r} new={no['summary'].get(k)!r}")
            if len(diffs) > 8:
                return diffs
    if lo["occupancy"] != no["occupancy"]:
        diffs.append(f"{tag}: 序列化 occupancy 不一致")
    return diffs


def run_case(payload: dict[str, Any], tag: str) -> bool:
    try:
        cfg, specs = new.parse_payload(payload)
    except new.SimError as exc:
        check(tag, False, f"新引擎解析失败（基线生成器应保证合法）：{exc}")
        return False

    ok = True
    for mode in (new.MODE_CUT, new.MODE_SAF):
        try:
            lsim = legacy.simulate(specs, cfg, mode)
            nsim = new.simulate(specs, cfg, mode)
            d1 = compare_sim_exact(lsim, nsim, f"{tag}/{mode}")
            lo = legacy.serialize_result(lsim, cfg)
            no = new.serialize_result(nsim, cfg)
            d2 = compare_serialized(lo, no, f"{tag}/{mode}")
        except Exception as exc:  # noqa: BLE001
            check(tag, False, f"{mode} 抛异常：{type(exc).__name__}: {exc}")
            return False
        diffs = d1 + d2
        if diffs:
            ok = False
            check(f"{tag} [{mode}] 与旧算法逐帧/占槽一致", False, "；".join(diffs[:4]))
            Path("/tmp/diff_payload.json").write_text(
                json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        else:
            check(f"{tag} [{mode}] 与旧算法逐帧/占槽一致", True,
                  f"n={len(specs)} peak={nsim['peak_slots']} "
                  f"idxPeak=({nsim['index_peak']['ready']},{nsim['index_peak']['evict']})")
    return ok


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--medium", action="store_true", help="追加 n<=2000 压力形状对照")
    args = ap.parse_args()

    rng = random.Random(20261204)

    # 0) 内置样例与既有核验场景文件
    sample = json.loads((ROOT / "sample_data.json").read_text(encoding="utf-8"))
    run_case(sample, "内置样例13帧")

    # 1) 随机批次（含同刻簇、边界相等、快慢出口、两种策略）
    for i in range(70):
        n = rng.randint(1, 220)
        payload = gen_payload(rng, n)
        run_case(payload, f"随机#{i:02d} n={n}")

    # 2) 定向边界
    edge_cases = [
        ("单帧14字节坏帧cut", {
            "rates": {"a": "100", "b": "100", "e": "100"}, "slots": 1,
            "policy": "evict_old",
            "frames": [{"port": "A", "t_ms": "0", "length": 14, "crc": False}]}),
        ("跨口同刻双帧slots1", {
            "rates": {"a": "100", "b": "100", "e": "10"}, "slots": 1,
            "policy": "evict_old",
            "frames": [
                {"port": "A", "t_ms": "0", "length": 1500, "crc": True},
                {"port": "B", "t_ms": "0", "length": 1500, "crc": True}]}),
        ("同刻释槽复用链", {
            "rates": {"a": "100", "b": "100", "e": "100"}, "slots": 1,
            "policy": "drop_new",
            "frames": [
                {"port": "A", "t_ms": "0", "length": 1500, "crc": True},
                {"port": "A", "t_ms": "0.12112", "length": 64, "crc": True},
                {"port": "B", "t_ms": "0.12112", "length": 14, "crc": False}]}),
        ("持续抢占小槽", {
            "rates": {"a": "100", "b": "100", "e": "10"}, "slots": 3,
            "policy": "evict_old",
            "frames": [
                {"port": "A", "t_ms": f"{i * 14}/100", "length": 1500,
                 "crc": (i % 137 != 0)} for i in range(120)] + [
                {"port": "B", "t_ms": f"{7 + i * 14}/100", "length": 1500,
                 "crc": (i % 113 != 0)} for i in range(120)]}),
    ]
    for name, payload in edge_cases:
        run_case(payload, name)

    if args.medium:
        for name, kw in [("中批持续抢占 n=1600", dict(n=1600, dense=True)),
                         ("中批稀疏到达 n=1600", dict(n=1600, sparse=True)),
                         ("中批随机 n=1200", dict(n=1200))]:
            run_case(gen_payload(rng, **kw), name)

    passed = sum(1 for _, ok, _ in CHECKS if ok)
    total = len(CHECKS)
    print(f"\n{'#' * 96}\n新旧引擎等价核对：{passed}/{total} 项检查通过\n{'#' * 96}")
    failed = [name for name, ok, _ in CHECKS if not ok]
    if failed:
        print("失败项：")
        for name in failed[:20]:
            print("  -", name)
        return 1
    print("全部一致：优化索引引擎与旧全量扫描算法在所有批次/模式上的")
    print("逐帧发送起止、抢占关系、丢弃结论与占槽序列完全相同。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
