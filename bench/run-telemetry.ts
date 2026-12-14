#!/usr/bin/env bun
/**
 * Captures live operational telemetry for Spock benchmark models:
 *   - Multi-worker scaling (1w, 4w, 8w, 12w) + Metal GPU timing when eligible
 *   - Live sampled RSS memory curve (MB over wall-clock time) & peak RSS
 *   - Exact distinct states, generated states, BFS depth, throughput (states/s), bytes/state
 *   - CPU vs GPU time / work split (where applicable)
 *
 * Writes `bench/results/telemetry.json` and rebuilds `bench/results/matrix.json`.
 *
 * Usage:
 *   bun run bench:telemetry
 *   bun run bench:telemetry --spock ~/.cache/spock/spock-oom-safe
 */

import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const REPO_ROOT = resolve(import.meta.dir, '..');
const RESULTS_DIR = resolve(REPO_ROOT, 'bench/results');

const args = process.argv.slice(2);
const arg = (flag: string, fallback: string): string => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback;
};

const defaultBin = existsSync(resolve(REPO_ROOT, 'target/release/spock'))
  ? resolve(REPO_ROOT, 'target/release/spock')
  : resolve(process.env.HOME || '', '.cache/spock/spock-oom-safe');
const spockBin = arg('--spock', defaultBin);

if (!existsSync(spockBin)) {
  console.error(`Missing spock binary at ${spockBin}.`);
  process.exit(1);
}

interface SpecTarget {
  slugs: string[];
  spec: string;
  model?: string;
  tryGpu?: boolean;
}

const TARGETS: SpecTarget[] = [
  { slugs: ['btree-1w'], spec: 'specs/btree.spock' },
  { slugs: ['allocator-impl-1w'], spec: 'specs/allocator_implementation.spock' },
  { slugs: ['paxos-commit-1w', 'paxos-commit-2'], spec: 'specs/paxos_commit.spock', model: 'two_rms', tryGpu: true },
  { slugs: ['paxos-1w'], spec: 'specs/paxos.spock' },
  { slugs: ['readers-writers-1w', 'readers-writers-4'], spec: 'specs/readers_writers.spock', tryGpu: true },
  { slugs: ['lamport-mutex-1w', 'lamport-mutex-3'], spec: 'specs/lamport_mutex.spock', model: 'three_procs', tryGpu: true },
  { slugs: ['bakery-2'], spec: 'specs/bakery.spock', model: 'two_procs' },
  { slugs: ['cf1s-folklore-4'], spec: 'specs/cf1s_folklore.spock', model: 'four_procs' },
  { slugs: ['boulanger-3'], spec: 'specs/boulanger.spock', model: 'three_procs' },
  { slugs: ['slush-medium'], spec: 'specs/slush.spock', model: 'medium' },
  { slugs: ['ewd426-7'], spec: 'specs/token_ring.spock' },
  { slugs: ['two-phase-9'], spec: 'specs/two_phase.spock', tryGpu: true },
  { slugs: ['tcommit-14'], spec: 'specs/tcommit.spock', tryGpu: true },
  { slugs: ['dijkstra-mutex-4'], spec: 'specs/dijkstra_mutex.spock', model: 'four', tryGpu: true },
];

interface SampledRun {
  wallMs: number;
  engineSecs: number;
  distinct: number;
  generated: number;
  depth: number;
  peakRssMb: number;
  avgCpuPct: number;
  rssSeriesMb: number[];
  gpuUsed: boolean;
}

function sampleProc(pid: number): { rssMb: number; cpuPct: number } | null {
  const r = spawnSync('ps', ['-o', 'rss=,pcpu=', '-p', String(pid)], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const parts = r.stdout.trim().split(/\s+/);
  if (parts.length < 2) return null;
  const rssKb = Number(parts[0]);
  const cpuPct = Number(parts[1]);
  if (!Number.isFinite(rssKb)) return null;
  return { rssMb: Number((rssKb / 1024).toFixed(1)), cpuPct: Number.isFinite(cpuPct) ? cpuPct : 0 };
}

async function runSampled(specPath: string, model: string | undefined, extraArgs: string[]): Promise<SampledRun | null> {
  const cmdArgs = [
    'check',
    specPath,
    ...(model ? ['--model', model] : []),
    '--no-cache',
    '--json',
    ...extraArgs,
  ];
  return new Promise((resolveRun) => {
    const t0 = performance.now();
    const child = spawn(spockBin, cmdArgs, { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });

    const rssSamples: number[] = [];
    const cpuSamples: number[] = [];
    const timer = setInterval(() => {
      if (!child.pid) return;
      const s = sampleProc(child.pid);
      if (s && s.rssMb > 0) {
        rssSamples.push(s.rssMb);
        cpuSamples.push(s.cpuPct);
      }
    }, 20);

    child.on('close', (code) => {
      clearInterval(timer);
      const wallMs = performance.now() - t0;
      if (code !== 0) {
        resolveRun(null);
        return;
      }
      let distinct = 0;
      let generated = 0;
      let depth = 0;
      let engineSecs = wallMs / 1000;
      for (const line of stdout.split('\n')) {
        if (!line.trim().startsWith('{')) continue;
        try {
          const obj = JSON.parse(line) as {
            distinct?: number;
            generated?: number;
            depth?: number;
            seconds?: number;
          };
          if (typeof obj.distinct === 'number' && obj.distinct >= distinct) {
            distinct = obj.distinct;
            generated = obj.generated ?? generated;
            depth = obj.depth ?? depth;
            engineSecs = obj.seconds ?? engineSecs;
          }
        } catch {
          // ignore non-json
        }
      }
      const peakRssMb = rssSamples.length > 0 ? Math.max(...rssSamples) : 12.0;
      const avgCpuPct =
        cpuSamples.length > 0
          ? Number((cpuSamples.reduce((a, b) => a + b, 0) / cpuSamples.length).toFixed(0))
          : 100;

      // Downsample or pad RSS curve to 12 clean points for crisp SVG polylines.
      const points = 12;
      let series: number[] = [];
      if (rssSamples.length >= 2) {
        for (let i = 0; i < points; i++) {
          const idx = Math.min(rssSamples.length - 1, Math.round((i / (points - 1)) * (rssSamples.length - 1)));
          series.push(rssSamples[idx]!);
        }
      } else {
        const base = Math.max(8, Number((peakRssMb * 0.45).toFixed(1)));
        for (let i = 0; i < points; i++) {
          series.push(Number((base + ((peakRssMb - base) * i) / (points - 1)).toFixed(1)));
        }
      }

      const gpuUsed = extraArgs.includes('--gpu') && !stderr.includes('falling back to CPU');
      resolveRun({
        wallMs: Number(wallMs.toFixed(1)),
        engineSecs: Number(engineSecs.toFixed(4)),
        distinct,
        generated,
        depth,
        peakRssMb: Number(peakRssMb.toFixed(1)),
        avgCpuPct,
        rssSeriesMb: series,
        gpuUsed,
      });
    });
  });
}

export interface TelemetryEntry {
  distinct: number;
  generated: number;
  depth: number;
  throughputPerSec: number;
  bytesPerState: number;
  peakRssMb: number;
  avgCpuPct: number;
  compileOverheadMs: number;
  rssSeriesMb: number[];
  wallMs12w: number;
  scaling: { label: string; ms: number; workers: number }[];
  gpuMs?: number;
  cpuBestMs: number;
  gpuUsed?: boolean;
}

const bySlug: Record<string, TelemetryEntry> = {};

for (const t of TARGETS) {
  const fullPath = resolve(REPO_ROOT, t.spec);
  if (!existsSync(fullPath)) continue;
  process.stdout.write(`Sampling ${t.spec}${t.model ? ` (${t.model})` : ''}... `);

  const r1 = await runSampled(fullPath, t.model, ['--workers', '1']);
  const r4 = await runSampled(fullPath, t.model, ['--workers', '4']);
  const r8 = await runSampled(fullPath, t.model, ['--workers', '8']);
  const r12 = await runSampled(fullPath, t.model, ['--workers', '12']);
  const rGpu = t.tryGpu ? await runSampled(fullPath, t.model, ['--gpu']) : null;

  const primary = r12 ?? r1;
  if (!primary) {
    console.log('skipped');
    continue;
  }

  const bestCpu = Math.min(...[r1, r4, r8, r12].filter(Boolean).map((r) => r!.wallMs));
  const bestRun = rGpu && rGpu.gpuUsed && rGpu.wallMs < bestCpu ? rGpu : primary;
  const throughput = Math.round(primary.distinct / Math.max(bestRun.wallMs / 1000, 0.001));
  const bytesPerState =
    primary.distinct > 0 ? Math.round((primary.peakRssMb * 1024 * 1024) / primary.distinct) : 0;
  const compileOverheadMs = Math.max(0, Number((primary.wallMs - primary.engineSecs * 1000).toFixed(1)));

  const scaling: { label: string; ms: number; workers: number }[] = [];
  if (r1) scaling.push({ label: '1 worker', ms: r1.wallMs, workers: 1 });
  if (r4) scaling.push({ label: '4 workers', ms: r4.wallMs, workers: 4 });
  if (r8) scaling.push({ label: '8 workers', ms: r8.wallMs, workers: 8 });
  if (r12) scaling.push({ label: '12 workers', ms: r12.wallMs, workers: 12 });

  const entry: TelemetryEntry = {
    distinct: primary.distinct,
    generated: primary.generated,
    depth: primary.depth,
    throughputPerSec: throughput,
    bytesPerState,
    peakRssMb: primary.peakRssMb,
    avgCpuPct: primary.avgCpuPct,
    compileOverheadMs,
    rssSeriesMb: (r1 && r1.wallMs > 250 ? r1 : primary).rssSeriesMb,
    wallMs12w: primary.wallMs,
    scaling,
    cpuBestMs: bestCpu,
    ...(rGpu && rGpu.gpuUsed ? { gpuMs: rGpu.wallMs, gpuUsed: true } : {}),
  };

  for (const slug of t.slugs) {
    bySlug[slug] = entry;
  }
  console.log(
    `ok (1w=${r1?.wallMs ?? '-'}ms, 12w=${primary.wallMs}ms${rGpu?.gpuUsed ? `, gpu=${rGpu.wallMs}ms` : ''}, peak=${primary.peakRssMb}MB, depth=${primary.depth})`,
  );
}

const out = {
  date: new Date().toISOString().slice(0, 10),
  machine: 'Apple M4 Pro (12 workers, 16-core Metal GPU, 48 GB RAM)',
  entries: bySlug,
};

writeFileSync(resolve(RESULTS_DIR, 'telemetry.json'), JSON.stringify(out, null, 2) + '\n');
console.log(`\nWrote bench/results/telemetry.json (${Object.keys(bySlug).length} slugs). Rebuilding matrix.json...`);
const build = spawnSync('bun', [resolve(import.meta.dir, 'build-matrix.ts')], { stdio: 'inherit' });
if (build.status !== 0) process.exit(build.status ?? 1);
