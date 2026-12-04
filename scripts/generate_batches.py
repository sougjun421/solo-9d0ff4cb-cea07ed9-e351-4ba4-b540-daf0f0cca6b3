#!/usr/bin/env python3
"""生成网管核验用的两个 2 万帧 JSON 批次（与 POST /api/simulate 同请求格式）。

输出到仓库 ``batches/`` 目录，可直接在演练页「批次文件」处选择，也可作为
curl/脚本的请求体：

* ``sustained_preempt_20k.json`` —— 持续抢占：A/B 各 100 Mbps、出口仅 10 Mbps、
  4 槽、evict_old；A/B 各 10000 帧，同口间隔 0.14 ms（大于 1500B 在 100M 入线
  上的接收时长 0.12 ms，满足不重叠校验），全局每 0.07 ms 一帧，出口每 1.2 ms
  才能发完一帧 → 槽位长期占满、抢占持续发生。
* ``sparse_arrival_20k.json`` —— 稀疏到达：A/B 各 100 Mbps、出口 100 Mbps、
  10000 槽（配置很大）、drop_new；每口每 10 ms 一帧、B 口错开 5 ms，记录跨度
  约 100 s（聚合 200 帧/s），每帧都在后续帧到达前收发完毕 → 无缓冲压力，
  候选索引峰值始终接近 1。

用法：
    python3 scripts/generate_batches.py
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "batches"

SUSTAINED_NAME = "sustained_preempt_20k.json"
SPARSE_NAME = "sparse_arrival_20k.json"


def _centi_ms(value_centi: int) -> str:
    """把 0.01 ms 整数单位格式化为精确十进制字符串（如 14 -> '0.14'）。"""
    return f"{value_centi // 100}.{value_centi % 100:02d}"


def make_sustained(per_port: int = 10_000) -> dict[str, Any]:
    frames: list[dict[str, Any]] = []
    # 先 A 后 B（与样例一致）；fid 按各口填报顺序编号 A1.. / B1..
    for i in range(per_port):
        frames.append({
            "port": "A",
            "t_ms": _centi_ms(14 * i),            # 0.14 ms 间隔
            "length": [1500, 1500, 1500, 1200, 64][i % 5],
            "crc": (i % 97 != 0),                 # 约 1% 坏帧
        })
    for i in range(per_port):
        frames.append({
            "port": "B",
            "t_ms": _centi_ms(7 + 14 * i),        # 错开 0.07 ms
            "length": [1500, 1500, 1500, 1200, 64][(i + 2) % 5],
            "crc": (i % 89 != 0),
        })
    return {
        "name": "持续抢占长记录（2万帧）",
        "description": (
            "A/B 各 100 Mbps 入线、出口 10 Mbps、共享 4 槽、抢占最旧未开传帧；"
            "A/B 各 10000 帧，同口间隔 0.14 ms，全局每 0.07 ms 一帧，"
            "出口发送 1500B 需 1.2 ms，槽位持续占满、抢占连锁不断。"
        ),
        "rates": {"a": "100", "b": "100", "e": "10"},
        "slots": 4,
        "policy": "evict_old",
        "frames": frames,
    }


def make_sparse(per_port: int = 10_000) -> dict[str, Any]:
    frames: list[dict[str, Any]] = []
    lengths = [64, 100, 512, 1200, 1500]
    for i in range(per_port):
        frames.append({
            "port": "A",
            "t_ms": f"{10 * i:.3f}",              # 每 10 ms 一帧
            "length": lengths[i % len(lengths)],
            "crc": (i % 131 != 0),
        })
    for i in range(per_port):
        frames.append({
            "port": "B",
            "t_ms": f"{5 + 10 * i:.3f}",           # 错开 5 ms
            "length": lengths[(i + 3) % len(lengths)],
            "crc": (i % 127 != 0),
        })
    return {
        "name": "稀疏到达长记录（2万帧，约100秒）",
        "description": (
            "A/B 各 100 Mbps 入线、出口 100 Mbps、共享 10000 槽、丢新帧；"
            "每口每 10 ms 一帧、B 口错开 5 ms，跨度约 100 s（聚合 200 帧/s），"
            "每帧在后续帧到达前已收发完毕，无缓冲丢帧，用于核对长记录与索引峰值。"
        ),
        "rates": {"a": "100", "b": "100", "e": "100"},
        "slots": 10000,
        "policy": "drop_new",
        "frames": frames,
    }


def main() -> int:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    for filename, payload in (
        (SUSTAINED_NAME, make_sustained()),
        (SPARSE_NAME, make_sparse()),
    ):
        path = OUT_DIR / filename
        path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        size_kb = path.stat().st_size / 1024
        print(f"写入 {path.relative_to(ROOT)}：{len(payload['frames'])} 帧，{size_kb:.0f} KB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
