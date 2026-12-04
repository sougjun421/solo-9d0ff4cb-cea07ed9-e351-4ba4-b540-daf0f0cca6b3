#!/usr/bin/env python3
"""两个 2 万帧核验批次的结果核对、耗时与选帧候选记录峰值测量。

批次由 scripts/generate_batches.py 生成到 batches/：
  * sustained_preempt_20k.json —— 持续抢占（4 槽 / evict_old / 出口 10M）
  * sparse_arrival_20k.json    —— 稀疏到达（10000 槽 / drop_new / 约 100 s）

检查内容：
  1. 两模式汇总计数自洽（五类结局之和 = n）；
  2. 被抢占 / 判坏丢弃 / 槽满丢新的帧均未开传；已开传帧无一被抢占；
  3. 出口发送区间互不重叠、时长 = 帧长*8/出线速率；抢占关系 victim_of 可追溯；
  4. 占槽序列全部落在 [0, slots]，峰值与 summary 一致；
  5. 选帧索引候选峰值不超过峰值占槽数（索引空间随当前占槽帧数增长）；
  6. --legacy 时再与 scripts/legacy_simcore.py 旧算法做逐帧精确对照。

另含 --scale：在 n=2k/5k/10k/20k 同形批次上计时，观察 O(n log n) 缩放。

用法：
    python3 scripts/bench_stress.py                # 跑两个批次 + 不变量
    python3 scripts/bench_stress.py --legacy        # 追加旧算法全量对照（较慢）
    python3 scripts/bench_stress.py --scale        # 规模缩放计时
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import sys
import time
from fractions import Fraction as F
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "scripts"))

import simcore as s  # noqa: E402
from generate_batches import make_sustained, make_sparse  # noqa: E402

BATCHES = [
    ("持续抢占 20k", ROOT / "batches" / "sustained_preempt_20k.json"),
    ("稀疏到达 20k", ROOT / "batches" / "sparse_arrival_20k.json"),
]

FAILS: list[str] = []


def check(cond: bool, msg: str) -> None:
    print(f"    [{'PASS' if cond else 'FAIL'}] {msg}")
    if not cond:
        FAILS.append(msg)


def load_legacy():
    spec = importlib.util.spec_from_file_location(
        "legacy_simcore", ROOT / "scripts" / "legacy_simcore.py")
    mod = importlib.util.module_from_spec(spec)  # type: ignore[arg-type]
    sys.modules["legacy_simcore"] = mod
    spec.loader.exec_module(mod)  # type: ignore[union-attr]
    return mod


def verify_invariants(payload: dict[str, Any], mode: str, sim: dict[str, Any],
                      ser: dict[str, Any]) -> None:
    cfg_slots = payload["slots"]
    frames = sim["frames"]
    by_id = {f.fid: f for f in frames}
    sm = ser["summary"]
    n = len(frames)

    buckets = {
        s.ST_DELIVERED: 0, s.ST_BAD_RX_DROP: 0, s.ST_BAD_PRE_DROP: 0,
        s.ST_FULL_NEW: 0, s.ST_EVICTED: 0,
    }
    for f in frames:
        buckets[f.result] = buckets.get(f.result, 0) + 1
    check(sum(buckets.values()) == n, f"{mode}: 五类结局计数之和 {sum(buckets.values())} == n={n}")
    check(sm["delivered_good"] == buckets[s.ST_DELIVERED]
          and sm["bad_after_tx_receiver_drop"] == buckets[s.ST_BAD_RX_DROP]
          and sm["bad_pre_tx_dropped"] == buckets[s.ST_BAD_PRE_DROP]
          and sm["dropped_full_new"] == buckets[s.ST_FULL_NEW]
          and sm["evicted_old"] == buckets[s.ST_EVICTED],
          f"{mode}: summary 计数与逐帧状态一致 {buckets}")

    # 已被抢占或判坏/槽满丢弃的帧不能再开传
    bad_drop = [f for f in frames if f.result in
                (s.ST_EVICTED, s.ST_BAD_PRE_DROP, s.ST_FULL_NEW)]
    check(all(f.tx_start is None for f in bad_drop),
          f"{mode}: {len(bad_drop)} 个丢弃/被抢帧全部未开传")
    # 已开传的帧不能被抢占
    check(all(not (f.result == s.ST_EVICTED and f.tx_start is not None) for f in frames),
          f"{mode}: 已开传帧无一被抢占")
    # 抢占关系可追溯，且被抢帧确实标记 evicted
    chain_ok = True
    for f in frames:
        if f.victim_of is not None:
            if f.result != s.ST_EVICTED or f.victim_of not in by_id:
                chain_ok = False
    check(chain_ok, f"{mode}: {sm['evicted_old']} 条抢占关系 victim_of 全部可追溯")

    # 出口区间不重叠 + 时长精确
    e_rate = F(str(payload["rates"]["e"]))
    tx = sorted((f for f in frames if f.tx_start is not None),
                key=lambda f: f.tx_start)
    overlap = False
    dur_ok = True
    for prev, cur in zip(tx, tx[1:]):
        if cur.tx_start < prev.tx_end:
            overlap = True
    for f in tx:
        expect_dur = F(f.length * 8) / (e_rate * 1000)
        if f.tx_duration != expect_dur or f.tx_end != f.tx_start + expect_dur:
            dur_ok = False
    check(not overlap, f"{mode}: {len(tx)} 个出口发送区间两两不重叠（单服务器非抢占）")
    check(dur_ok, f"{mode}: 全部发送时长 = 帧长×8/出线速率（Fraction 精确）")

    # 占槽序列边界与峰值
    counts = [c for _t, c in sim["occupancy"]]
    check(all(0 <= c <= cfg_slots for c in counts),
          f"{mode}: 占槽序列 {len(counts)} 点全部在 [0,{cfg_slots}]")
    check(max(counts) == sim["peak_slots"] == sm["peak_slots"],
          f"{mode}: 峰值槽位 {sim['peak_slots']} 与曲线/summary 一致")
    rp, ep = sim["index_peak"]["ready"], sim["index_peak"]["evict"]
    check(rp <= sim["peak_slots"] and ep <= sim["peak_slots"],
          f"{mode}: 选帧索引候选峰值 ready={rp} evict={ep} 均 ≤ 峰值占槽 {sim['peak_slots']}")
    print(f"      候选记录峰值：出口待发堆 ready_peak={rp}；可抢占堆 evict_peak={ep}"
          f"（当前占槽峰值 {sim['peak_slots']}）")


def run_batch(label: str, path: Path, legacy_mod=None) -> None:
    print(f"\n{'=' * 100}\n批次：{label}  ({path.name})\n{'=' * 100}")
    payload = json.loads(path.read_text(encoding="utf-8"))
    n = len(payload["frames"])
    print(f"  n={n}  rates={payload['rates']}  slots={payload['slots']}  policy={payload['policy']}")

    t_all = time.perf_counter()
    out = s.run_payload(payload)
    wall_all = (time.perf_counter() - t_all) * 1000
    print(f"  run_payload 端到端（解析+两模式仿真+序列化）：{wall_all:.0f} ms")

    cfg, specs = s.parse_payload(payload)
    for mode in (s.MODE_CUT, s.MODE_SAF):
        t0 = time.perf_counter()
        sim = s.simulate(specs, cfg, mode)
        t_sim = (time.perf_counter() - t0) * 1000
        ser = s.serialize_result(sim, cfg)
        sm = ser["summary"]
        print(f"\n  ● {sm['mode_label']}")
        print(f"    引擎耗时(外部计时) {t_sim:.0f} ms；引擎内部计时 {sm['engine_elapsed_ms']} ms；"
              f"吞吐 ≈ {n / max(t_sim, 1) * 1000:,.0f} 帧/s（单模式）")
        print(f"    送达好帧 {sm['delivered_good']}｜坏帧上线接收端丢 "
              f"{sm['bad_after_tx_receiver_drop']}（占线 {sm['bad_egress_occupy_ms']} ms）"
              f"｜坏帧未发即弃 {sm['bad_pre_tx_dropped']}")
        print(f"    槽满丢新 {sm['dropped_full_new']}｜抢占旧帧 {sm['evicted_old']}"
              f"｜好帧被挤 {sm['good_squeezed']}｜峰值槽位 {sm['peak_slots']}/{sm['slots']}"
              f"｜末帧发完 {sm['last_tx_end_ms']} ms")
        verify_invariants(payload, mode, sim, ser)

        if legacy_mod is not None:
            t0 = time.perf_counter()
            lsim = legacy_mod.simulate(specs, cfg, mode)
            lser = legacy_mod.serialize_result(lsim, cfg)
            t_leg = (time.perf_counter() - t0) * 1000
            print(f"    旧算法对照耗时 {t_leg:.0f} ms（新引擎加速比 ≈ {t_leg / max(t_sim, 1):.1f}×）")
            from diff_engines import compare_sim_exact, compare_serialized
            d1 = compare_sim_exact(lsim, sim, f"{path.name}/{mode}")
            d2 = compare_serialized(lser, ser, f"{path.name}/{mode}")
            check(not d1 and not d2,
                  f"{mode}: 与旧算法 20k 全量逐帧/占槽/汇总完全一致"
                  + ("；差异：" + "；".join((d1 + d2)[:3]) if (d1 or d2) else ""))


def scale_sweep() -> None:
    print(f"\n{'=' * 100}\n规模缩放计时（新索引引擎，每档两模式）\n{'=' * 100}")
    print(f"{'形状':<10}{'n':>7}{'mode':>6}{'引擎ms':>10}{'readyPeak':>11}{'evictPeak':>10}")
    for maker, shape in ((make_sustained, "持续抢占"), (make_sparse, "稀疏到达")):
        for per in (1000, 2500, 5000, 10000):
            payload = maker(per_port=per)
            cfg, specs = s.parse_payload(payload)
            n = len(specs)
            for mode in (s.MODE_CUT, s.MODE_SAF):
                # 预热一次（不计），再计时
                s.simulate(specs, cfg, mode)
                t0 = time.perf_counter()
                sim = s.simulate(specs, cfg, mode)
                dt = (time.perf_counter() - t0) * 1000
                print(f"{shape:<10}{n:>7}{mode:>6}{dt:>10.0f}"
                      f"{sim['index_peak']['ready']:>11}{sim['index_peak']['evict']:>10}")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--legacy", action="store_true", help="用旧算法对 20k 批次做全量对照")
    ap.add_argument("--scale", action="store_true", help="输出规模缩放计时表")
    args = ap.parse_args()

    legacy_mod = load_legacy() if args.legacy else None
    for label, path in BATCHES:
        if not path.exists():
            print(f"缺少批次文件 {path}，先运行 python3 scripts/generate_batches.py")
            return 2
        run_batch(label, path, legacy_mod)

    if args.scale:
        scale_sweep()

    print(f"\n{'#' * 100}")
    if FAILS:
        print(f"核验发现 {len(FAILS)} 个问题：")
        for m in FAILS:
            print("  -", m)
        return 1
    print("两个 2 万帧批次的结果、不变量与候选记录峰值全部核对通过。")
    print("#" * 100)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
