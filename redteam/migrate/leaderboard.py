#!/usr/bin/env python3
"""Benchmark `spock migrate --verify` against all 158 real-world TLA+ specs
from https://tlaplus-leaderboard.julin.ai/real-specs/index.html.

Usage:
  redteam/migrate/leaderboard.py [--spock BIN] [--examples DIR] [--timeout 15] [--filter SUBSTR]
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import subprocess
import sys
from collections import Counter
from pathlib import Path


def index_manifests(repo: Path) -> dict[str, tuple[Path, Path]]:
    ex = repo / "specifications"
    out: dict[str, tuple[Path, Path]] = {}
    for mf in glob.glob(str(ex / "**" / "manifest.json"), recursive=True):
        try:
            data = json.loads(Path(mf).read_text())
        except Exception:
            continue
        for mod in data.get("modules", []):
            tla_full = repo / mod.get("path", "")
            for mdl in mod.get("models", []):
                cfg_rel = mdl.get("path", "")
                if cfg_rel:
                    cfg_full = repo / cfg_rel
                    key = os.path.relpath(cfg_full, ex)[:-4]
                    out[key] = (tla_full, cfg_full)
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument(
        "--spock",
        default=os.environ.get("SPOCK", "target/release/spock"),
        help="Path to spock binary",
    )
    ap.add_argument(
        "--examples",
        default=os.path.expanduser("~/Developer/github.com/tlaplus/Examples/main"),
        help="Path to tlaplus/Examples checkout root",
    )
    ap.add_argument("--timeout", type=float, default=15.0, help="Per-model timeout (s)")
    ap.add_argument("--filter", default="", help="Only run models containing SUBSTR")
    ap.add_argument("--clusters", type=int, default=20, help="Show top N error clusters")
    ap.add_argument("--list-agree", action="store_true", help="Print every agreeing model")
    args = ap.parse_args()

    here = Path(__file__).resolve().parent
    manifest = json.loads((here / "leaderboard.json").read_text())
    repo = Path(args.examples).expanduser()
    ex = repo / "specifications"
    if not ex.is_dir():
        print(f"error: examples dir not found: {ex}", file=sys.stderr)
        return 2

    idx = index_manifests(repo)
    models = manifest["models"]
    if args.filter:
        models = [m for m in models if args.filter.lower() in m["model"].lower()]

    agree: list[tuple[str, str, int]] = []
    mismatch: list[tuple[str, str]] = []
    timeouts: list[tuple[str, str, int | None]] = []
    tc_fail: list[tuple[str, int, str]] = []
    parse_err: list[tuple[str, str]] = []
    clusters: Counter[str] = Counter()
    cluster_ex: dict[str, list[str]] = {}

    for m in models:
        name = m["model"]
        recorded = m["recorded"]
        exp_states = m["states"]
        if name in idx:
            tla, cfg = idx[name]
        else:
            tla, cfg = ex / f"{name}.tla", ex / f"{name}.cfg"
        if not (tla.is_file() and cfg.is_file()):
            parse_err.append((name, "missing files"))
            continue

        try:
            p = subprocess.run(
                [args.spock, "migrate", str(tla), str(cfg), "--verify", "--json"],
                capture_output=True,
                text=True,
                timeout=args.timeout,
            )
        except subprocess.TimeoutExpired:
            timeouts.append((name, recorded, exp_states))
            continue

        try:
            d = json.loads(p.stdout)
        except Exception:
            raw = (p.stderr or p.stdout).strip()
            msg = raw.splitlines()[0] if raw else f"exit {p.returncode}"
            parse_err.append((name, msg))
            key = msg[:90]
            clusters[key] += 1
            cluster_ex.setdefault(key, []).append(name)
            continue

        te = d.get("typecheck_errors", [])
        if te:
            tc_fail.append((name, len(te), te[0]))
            key = te[0].splitlines()[0][:90]
            clusters[key] += 1
            cluster_ex.setdefault(key, []).append(name)
            continue

        v = d.get("verify")
        if not v:
            mismatch.append((name, "missing verify block"))
            continue
        outcome = v["outcome"]
        got_ok = outcome == "Ok"
        exp_ok = recorded == "pass"
        got_states = v["distinct"]
        if got_ok == exp_ok and (exp_states is None or not exp_ok or got_states == exp_states):
            agree.append((name, recorded, got_states))
        else:
            mismatch.append(
                (name, f"exp=({recorded},{exp_states}) got=({outcome},{got_states})")
            )

    print(f"=== TLA+ Leaderboard Real-Specs ({len(models)} models, timeout={args.timeout}s) ===")
    print(f"AGREE:          {len(agree)} / {len(models)}")
    print(f"MISMATCH:       {len(mismatch)}")
    print(f"TIMEOUT:        {len(timeouts)}")
    print(f"TYPECHECK FAIL: {len(tc_fail)}")
    print(f"PARSE/OTHER:    {len(parse_err)}")

    if args.list_agree:
        print("\n--- AGREE ---")
        for name, rec, st in agree:
            print(f"  {name} ({rec}, {st} states)")

    if mismatch:
        print("\n--- MISMATCHES ---")
        for name, detail in mismatch:
            print(f"  {name}: {detail}")

    if timeouts:
        print("\n--- TIMEOUTS ---")
        for name, rec, st in timeouts:
            print(f"  {name} (exp={rec}, states={st})")

    if clusters:
        print(f"\n--- TOP {args.clusters} FAILURE CLUSTERS ---")
        for msg, cnt in clusters.most_common(args.clusters):
            print(f"{cnt:3d}x  {msg}")
            print(f"      e.g. {', '.join(cluster_ex[msg][:4])}")

    return 1 if mismatch else 0


if __name__ == "__main__":
    raise SystemExit(main())
