/**
 * /benchmarks — Interactive Unified Benchmark Matrix (AlloyKit-style):
 * suite switcher pills (158-Spec Arena, Multi-Checker Matrix, Unbounded Proofs, Numeric & GPU),
 * clickable expandable rows with flush inline detail drawer, SVG horizontal comparison bars
 * (strict-CSP compliant: zero inline style= attributes), reproduce prompts, and deep links.
 */
import { esc } from './html.ts';
import { pageHero, pageShell, REPO, sectionBand } from './ui.ts';

type Cell =
  | { readonly kind: 'ok'; readonly secs: number; readonly sub?: string; readonly excludedFromBest?: boolean }
  | { readonly kind: 'err'; readonly label: string }
  | { readonly kind: 'na'; readonly label?: string };

interface BarEntry {
  readonly label: string;
  readonly secs: number;
  readonly ours?: boolean;
}

interface ArenaRow {
  readonly slug: string;
  readonly kind: 'arena' | 'core';
  readonly name: string;
  readonly detail: string;
  readonly states: string;
  readonly parity: string;
  readonly metric1: { readonly headline: string; readonly before: string; readonly after: string; readonly neutral?: boolean };
  readonly metric2: { readonly headline: string; readonly before: string; readonly after: string; readonly neutral?: boolean };
  readonly summary: string;
  readonly specHref: string;
  readonly specLabel: string;
  readonly reproduceCmd: string;
  readonly mode: string;
  readonly bars: readonly BarEntry[];
}

interface MatrixRow {
  readonly slug: string;
  readonly rubric: string;
  readonly detail: string;
  readonly scale: string;
  readonly spock: Cell;
  readonly warpspec: Cell;
  readonly tlats: Cell;
  readonly everystate: Cell;
  readonly tlc: Cell;
  readonly quint: Cell;
  readonly summary: string;
  readonly specHref: string;
  readonly reproduceCmd: string;
}

interface NumericRow {
  readonly slug: string;
  readonly group: string;
  readonly name: string;
  readonly detail: string;
  readonly scale: string;
  readonly spockVal: string;
  readonly spockSub?: string;
  readonly baselineVal: string;
  readonly baselineName: string;
  readonly speedup: string;
  readonly summary: string;
  readonly reproduceCmd: string;
  readonly bars: readonly BarEntry[];
}

const ok = (secs: number, sub?: string, excludedFromBest = false): Cell => ({
  kind: 'ok',
  secs,
  sub,
  excludedFromBest,
});
const err = (label: string): Cell => ({ kind: 'err', label });
const na = (label = 'no port'): Cell => ({ kind: 'na', label });

const ARENA_ROWS: readonly ArenaRow[] = [
  {
    slug: 'arena-158-auto',
    kind: 'arena',
    name: '158 Real-Specs Arena',
    detail: 'All 158 tlaplus/Examples models',
    states: '158 specs',
    parity: '158/158 TLC',
    metric1: { headline: '#1 · 1.12×', before: '23.86 s', after: '21.33 s' },
    metric2: { headline: '#1 · 1.02×', before: '91.15 s', after: '89.23 s' },
    summary:
      'Complete 158-model TLA+ Leaderboard Real-Specs suite migrated via spock migrate and checked with --exact --no-cache (unreduced 1:1 TLC BFS counts, zero COI/POR). Spock v0.18 takes #1 in both multi-core auto (21.33 s vs ttla 23.86 s; 21.26 s with default COI+POR) and single-worker mode (89.23 s vs ttla 91.15 s).',
    specHref: `${REPO}/blob/main/bench/results/v0.18-arena.json`,
    specLabel: 'v0.18-arena.json',
    reproduceCmd: 'python3 redteam/migrate/leaderboard.py --spock target/release/spock --examples ~/tlaplus-examples',
    mode: 'CPU · --exact --no-cache',
    bars: [
      { label: 'Spock 0.18 (default)', secs: 21.26, ours: true },
      { label: 'Spock 0.18 (--exact)', secs: 21.33, ours: true },
      { label: 'ttla 0.12.0 (auto)', secs: 23.86 },
      { label: 'Spock 0.18 (1w)', secs: 89.23, ours: true },
      { label: 'ttla 0.12.0 (1w)', secs: 91.15 },
    ],
  },
  {
    slug: 'btree-1w',
    kind: 'core',
    name: 'B-Tree',
    detail: 'specs/btree.spock (1w CPU)',
    states: '374,727',
    parity: 'Exact',
    metric1: { headline: '1.53×', before: '2.04 s', after: '1.33 s' },
    metric2: { headline: '−34.8%', before: '2,041 ms', after: '1,331 ms' },
    summary:
      'Nested map/sequence B-tree operations stress value-passing helpers and small-state hashing. Wyhash 4-lane folding and direct infallible JIT helpers cut single-worker runtime by 35% vs v0.17.',
    specHref: `${REPO}/blob/main/specs/btree.spock`,
    specLabel: 'btree.spock',
    reproduceCmd: 'spock check specs/btree.spock --workers 1 --no-cache',
    mode: '1-worker CPU · JIT',
    bars: [
      { label: 'Spock 0.18 (1w)', secs: 1.331, ours: true },
      { label: 'Spock 0.17 (1w)', secs: 2.041 },
    ],
  },
  {
    slug: 'allocator-impl-1w',
    kind: 'core',
    name: 'AllocatorImpl',
    detail: 'specs/allocator_implementation.spock (1w)',
    states: '17,701',
    parity: 'Exact',
    metric1: { headline: '1.48×', before: '937 ms', after: '635 ms' },
    metric2: { headline: '−32.3%', before: '937 ms', after: '635 ms' },
    summary:
      'Resource allocator refinement spec with quantified sets and schedules. Hybrid synchronous Tier-1 JIT promotion eliminates cold-start lag.',
    specHref: `${REPO}/blob/main/specs/allocator_implementation.spock`,
    specLabel: 'allocator_implementation.spock',
    reproduceCmd: 'spock check specs/allocator_implementation.spock --workers 1 --no-cache',
    mode: '1-worker CPU · JIT',
    bars: [
      { label: 'Spock 0.18 (1w)', secs: 0.635, ours: true },
      { label: 'Spock 0.17 (1w)', secs: 0.937 },
    ],
  },
  {
    slug: 'paxos-commit-1w',
    kind: 'core',
    name: 'PaxosCommit',
    detail: 'specs/paxos_commit.spock (1w CPU)',
    states: '1,321,761',
    parity: 'Exact',
    metric1: { headline: '1.42×', before: '4.12 s', after: '2.90 s' },
    metric2: { headline: '−29.6%', before: '4,116 ms', after: '2,899 ms' },
    summary:
      '1.32M-state Paxos Commit protocol. Cache-line-aligned SmallL1 deduplication and direct JIT helpers save 1.22 s on a single core vs v0.17.',
    specHref: `${REPO}/blob/main/specs/paxos_commit.spock`,
    specLabel: 'paxos_commit.spock',
    reproduceCmd: 'spock check specs/paxos_commit.spock --workers 1 --no-cache',
    mode: '1-worker CPU · JIT',
    bars: [
      { label: 'Spock 0.18 (1w)', secs: 2.899, ours: true },
      { label: 'Spock 0.17 (1w)', secs: 4.116 },
    ],
  },
  {
    slug: 'paxos-1w',
    kind: 'core',
    name: 'Paxos',
    detail: 'specs/paxos.spock (1w CPU)',
    states: '25',
    parity: 'Exact',
    metric1: { headline: '1.41×', before: '1.29 s', after: '917 ms' },
    metric2: { headline: '−28.9%', before: '1,290 ms', after: '917 ms' },
    summary:
      'Heavy quorum/message-set comprehension transitions in single-decree Paxos. Direct helper calls and fast set/map layout cut runtime 29% vs v0.17.',
    specHref: `${REPO}/blob/main/specs/paxos.spock`,
    specLabel: 'paxos.spock',
    reproduceCmd: 'spock check specs/paxos.spock --workers 1 --no-cache',
    mode: '1-worker CPU · JIT',
    bars: [
      { label: 'Spock 0.18 (1w)', secs: 0.917, ours: true },
      { label: 'Spock 0.17 (1w)', secs: 1.29 },
    ],
  },
  {
    slug: 'readers-writers-1w',
    kind: 'core',
    name: 'ReadersWriters',
    detail: 'specs/readers_writers.spock (1w CPU)',
    states: '21,527',
    parity: 'Exact',
    metric1: { headline: '1.36×', before: '494 ms', after: '363 ms' },
    metric2: { headline: '−26.4%', before: '494 ms', after: '363 ms' },
    summary:
      'Readers-writers lock with queue fairness and liveness properties.',
    specHref: `${REPO}/blob/main/specs/readers_writers.spock`,
    specLabel: 'readers_writers.spock',
    reproduceCmd: 'spock check specs/readers_writers.spock --workers 1 --no-cache',
    mode: '1-worker CPU · JIT',
    bars: [
      { label: 'Spock 0.18 (1w)', secs: 0.363, ours: true },
      { label: 'Spock 0.17 (1w)', secs: 0.494 },
    ],
  },
  {
    slug: 'lamport-mutex-1w',
    kind: 'core',
    name: 'LamportMutex',
    detail: 'specs/lamport_mutex.spock (1w CPU)',
    states: '724,274',
    parity: 'Exact',
    metric1: { headline: '1.29×', before: '1.01 s', after: '786 ms' },
    metric2: { headline: '−22.5%', before: '1,014 ms', after: '786 ms' },
    summary:
      'Lamport distributed mutual exclusion across 3 processes (724K distinct states) — 1.29× faster single-threaded than v0.17.',
    specHref: `${REPO}/blob/main/specs/lamport_mutex.spock`,
    specLabel: 'lamport_mutex.spock',
    reproduceCmd: 'spock check specs/lamport_mutex.spock --workers 1 --no-cache',
    mode: '1-worker CPU · JIT',
    bars: [
      { label: 'Spock 0.18 (1w)', secs: 0.786, ours: true },
      { label: 'Spock 0.17 (1w)', secs: 1.014 },
    ],
  },
];

const MATRIX_GROUPS: readonly { readonly title: string; readonly rows: readonly MatrixRow[] }[] = [
  {
    title: 'Multi-checker finite models (Apple M4 Pro · 12 workers / Metal GPU · 120 s timeout)',
    rows: [
      {
        slug: 'two-phase-9',
        rubric: 'TwoPhase',
        detail: '9 RMs',
        scale: '10,340,352',
        spock: ok(0.136),
        warpspec: ok(0.168),
        tlats: ok(7.867),
        everystate: ok(15.776),
        tlc: ok(49.518),
        quint: ok(107.958),
        summary: 'Two-Phase Commit with 9 resource managers (10.34M exact states). 364× faster than TLC and 794× faster than Quint.',
        specHref: `${REPO}/blob/main/specs/two_phase.spock`,
        reproduceCmd: 'spock check specs/two_phase.spock --gpu --no-cache',
      },
      {
        slug: 'two-phase-10',
        rubric: 'TwoPhase',
        detail: '10 RMs',
        scale: '61,515,776',
        spock: ok(0.68),
        warpspec: ok(0.727),
        tlats: ok(57.08),
        everystate: ok(117.895),
        tlc: err('timeout >2m'),
        quint: err('timeout >2m'),
        summary: '61.5M exact canonical states checked in 680 ms on Apple M4 Pro Metal GPU while TLC and Quint time out past 2 minutes.',
        specHref: `${REPO}/blob/main/specs/two_phase.spock`,
        reproduceCmd: 'spock check specs/two_phase.spock --gpu --no-cache',
      },
      {
        slug: 'two-phase-11',
        rubric: 'TwoPhase',
        detail: '11 RMs',
        scale: '366,993,408',
        spock: ok(4.06),
        warpspec: ok(5.69),
        tlats: err('timeout >2m'),
        everystate: err('timeout >2m'),
        tlc: err('timeout >2m'),
        quint: err('timeout >2m'),
        summary: '367M exact states explored in 4.06 s with zero lossy fingerprints — 1.40× faster than warpspec; every CPU-only checker times out.',
        specHref: `${REPO}/blob/main/specs/two_phase.spock`,
        reproduceCmd: 'spock check specs/two_phase.spock --gpu --no-cache',
      },
      {
        slug: 'tcommit-14',
        rubric: 'TCommit',
        detail: '14 RMs',
        scale: '4,799,352',
        spock: ok(0.088),
        warpspec: ok(0.268),
        tlats: ok(12.987),
        everystate: ok(79.57),
        tlc: ok(45.249),
        quint: ok(36.986),
        summary: 'Transaction Commit across 14 resource managers (4.80M states) finished in 88 ms — 514× faster than TLC and 3.0× faster than warpspec.',
        specHref: `${REPO}/blob/main/specs/tcommit.spock`,
        reproduceCmd: 'spock check specs/tcommit.spock --gpu --no-cache',
      },
      {
        slug: 'readers-writers-4',
        rubric: 'ReadersWriters',
        detail: '4 actors',
        scale: '2,192,020',
        spock: ok(0.214),
        warpspec: ok(0.254),
        tlats: ok(1.179),
        everystate: ok(8.607),
        tlc: ok(6.33),
        quint: ok(22.973),
        summary: '2.19M exact states in 214 ms — 29.6× faster than TLC and 107× faster than Quint.',
        specHref: `${REPO}/blob/main/specs/readers_writers.spock`,
        reproduceCmd: 'spock check specs/readers_writers.spock --gpu --no-cache',
      },
      {
        slug: 'ewd426-7',
        rubric: 'EWD426 TokenRing',
        detail: '7 nodes',
        scale: '823,543',
        spock: ok(0.115),
        warpspec: ok(3.577),
        tlats: ok(0.803),
        everystate: ok(0.426),
        tlc: ok(1.745),
        quint: ok(7.189),
        summary: 'Dijkstra self-stabilizing 7-node token ring (823K states) in 115 ms — 31× faster than warpspec and 15× faster than TLC.',
        specHref: `${REPO}/blob/main/specs/token_ring.spock`,
        reproduceCmd: 'spock check specs/token_ring.spock --no-cache',
      },
    ],
  },
  {
    title: 'Protocol & mega-state models (up to 562M exact states)',
    rows: [
      {
        slug: 'bakery-2',
        rubric: 'Bakery',
        detail: 'two_procs',
        scale: '655,200',
        spock: ok(0.239),
        warpspec: ok(67.722),
        tlats: ok(2.073),
        everystate: ok(2.23),
        tlc: ok(5.33),
        quint: na(),
        summary: 'Lamport Bakery algorithm (655K states) in 239 ms — 22× faster than TLC and 283× faster than warpspec.',
        specHref: `${REPO}/blob/main/specs/bakery.spock`,
        reproduceCmd: 'spock check specs/bakery.spock --model two_procs --no-cache',
      },
      {
        slug: 'lamport-mutex-3',
        rubric: 'LamportMutex',
        detail: 'three_procs',
        scale: '724,274',
        spock: ok(0.108),
        warpspec: ok(0.467),
        tlats: ok(1.331),
        everystate: ok(1.14),
        tlc: ok(4.15),
        quint: err('TLC error'),
        summary: '724K exact states in 108 ms — 38× faster than TLC and 4.3× faster than warpspec.',
        specHref: `${REPO}/blob/main/specs/lamport_mutex.spock`,
        reproduceCmd: 'spock check specs/lamport_mutex.spock --model three_procs --gpu --no-cache',
      },
      {
        slug: 'paxos-commit-2',
        rubric: 'PaxosCommit',
        detail: 'two_rms',
        scale: '1,321,761',
        spock: ok(0.121),
        warpspec: ok(0.27),
        tlats: ok(4.161),
        everystate: ok(4.84),
        tlc: ok(21.56),
        quint: na(),
        summary: '1.32M exact states in 121 ms — 178× faster than TLC and 2.2× faster than warpspec.',
        specHref: `${REPO}/blob/main/specs/paxos_commit.spock`,
        reproduceCmd: 'spock check specs/paxos_commit.spock --model two_rms --gpu --no-cache',
      },
      {
        slug: 'cf1s-folklore-4',
        rubric: 'CF1S Folklore',
        detail: 'four_procs · LTL',
        scale: '2,057,174',
        spock: ok(1.0),
        warpspec: ok(0.304, 'safety only', true),
        tlats: ok(10.526),
        everystate: ok(6.52),
        tlc: ok(30.9),
        quint: na(),
        summary: 'Full safety + LTL liveness verification across 2.06M states in 1.00 s (31× faster than TLC; warpspec skips LTL properties).',
        specHref: `${REPO}/blob/main/specs/cf1s_folklore.spock`,
        reproduceCmd: 'spock check specs/cf1s_folklore.spock --model four_procs --no-cache',
      },
      {
        slug: 'boulanger-3',
        rubric: 'Boulanger',
        detail: 'three_procs',
        scale: '7,866,982',
        spock: ok(1.919, 'CPU'),
        warpspec: ok(0.303, 'GPU'),
        tlats: ok(5.5),
        everystate: ok(29.11),
        tlc: ok(34.87),
        quint: na(),
        summary: '7.87M states checked on CPU in 1.92 s (18× faster than TLC, 15× faster than everystate).',
        specHref: `${REPO}/blob/main/specs/boulanger.spock`,
        reproduceCmd: 'spock check specs/boulanger.spock --model three_procs --no-cache',
      },
      {
        slug: 'slush-medium',
        rubric: 'Slush',
        detail: 'medium',
        scale: '9,886,336',
        spock: ok(2.49, 'CPU · v0.18'),
        warpspec: ok(0.325, 'GPU'),
        tlats: ok(7.785),
        everystate: ok(18.03),
        tlc: ok(45.02),
        quint: na(),
        summary: 'Avalanche Slush consensus (9.89M states) improved from 3.52 s in v0.16 to 2.49 s on CPU in v0.18 (18× faster than TLC).',
        specHref: `${REPO}/blob/main/specs/slush.spock`,
        reproduceCmd: 'spock check specs/slush.spock --model medium --no-cache',
      },
      {
        slug: 'dijkstra-mutex-4',
        rubric: 'DijkstraMutex',
        detail: 'four',
        scale: '33,288,512',
        spock: ok(0.298),
        warpspec: ok(0.425),
        tlats: ok(53.926),
        everystate: ok(36.27),
        tlc: ok(88.31),
        quint: na(),
        summary: '33.29M exact states in 298 ms on Apple M4 Pro Metal GPU — 296× faster than TLC.',
        specHref: `${REPO}/blob/main/specs/dijkstra_mutex.spock`,
        reproduceCmd: 'spock check specs/dijkstra_mutex.spock --model four --gpu --no-cache',
      },
      {
        slug: 'ewd998-4',
        rubric: 'EWD998',
        detail: 'N = 4',
        scale: '248,006,200',
        spock: ok(1.65),
        warpspec: ok(37.745),
        tlats: err('timeout >2m'),
        everystate: err('timeout >2m'),
        tlc: ok(401.5),
        quint: na(),
        summary: 'Async termination detection (248M exact states) in 1.65 s — 22.9× faster than warpspec and 243× faster than TLC.',
        specHref: `${REPO}/blob/main/specs/ewd998.spock`,
        reproduceCmd: 'spock check specs/ewd998.spock --gpu --no-cache',
      },
      {
        slug: 'kvstore-k2v2t4',
        rubric: 'KeyValueStore',
        detail: 'k2v2t4',
        scale: '343,576,953',
        spock: ok(4.54),
        warpspec: ok(8.862),
        tlats: err('timeout >2m'),
        everystate: err('timeout >2m'),
        tlc: err('timeout >2m'),
        quint: na(),
        summary: 'Snapshot-isolated KV store (343.6M exact states) in 4.54 s — 1.95× faster than warpspec while every CPU checker times out.',
        specHref: `${REPO}/blob/main/specs/kvstore.spock`,
        reproduceCmd: 'spock check specs/kvstore.spock --gpu --no-cache',
      },
      {
        slug: 'lamport-mutex-4',
        rubric: 'LamportMutex',
        detail: 'N = 4, C = 5',
        scale: '561,679,480',
        spock: ok(17.86),
        warpspec: ok(72.329),
        tlats: err('timeout >2m'),
        everystate: err('timeout >2m'),
        tlc: ok(1824),
        quint: err('TLC error'),
        summary: '561.7M exact states checked in 17.86 s — 4.05× faster than warpspec and 102× faster than TLC (which takes over 30 minutes).',
        specHref: `${REPO}/blob/main/specs/lamport_mutex.spock`,
        reproduceCmd: 'spock check specs/lamport_mutex.spock --gpu --no-cache',
      },
    ],
  },
];

const PROOF_ROWS: readonly MatrixRow[] = [
  {
    slug: 'proof-tcommit',
    rubric: 'TCommit',
    detail: 'any N',
    scale: '5 VCs',
    spock: ok(0.02, '10 ms cached'),
    warpspec: na('n/a'),
    tlats: na('TLAPM'),
    everystate: na('n/a'),
    tlc: na('n/a'),
    quint: na('n/a'),
    summary: 'Unbounded inductive safety proof for Transaction Commit over any number of resource managers (5 verification conditions).',
    specHref: `${REPO}/blob/main/specs/tcommit.spock`,
    reproduceCmd: 'spock prove specs/tcommit.spock --no-cache',
  },
  {
    slug: 'proof-simple',
    rubric: 'Simple',
    detail: 'any N',
    scale: '48 VCs',
    spock: ok(0.11, '30 ms cached'),
    warpspec: na('n/a'),
    tlats: na('TLAPM'),
    everystate: na('n/a'),
    tlc: na('n/a'),
    quint: na('n/a'),
    summary: 'Unbounded inductive invariant proof (48 VCs) discharged automatically in 110 ms cold / 30 ms cached.',
    specHref: `${REPO}/blob/main/specs/simple.spock`,
    reproduceCmd: 'spock prove specs/simple.spock --no-cache',
  },
  {
    slug: 'proof-lockhs',
    rubric: 'LockHS',
    detail: 'any N',
    scale: '115 VCs',
    spock: ok(0.13, '10 ms cached'),
    warpspec: na('n/a'),
    tlats: na('TLAPM'),
    everystate: na('n/a'),
    tlc: na('n/a'),
    quint: na('n/a'),
    summary: 'Mutual exclusion proof with auxiliary variables (115 VCs) proved in 130 ms.',
    specHref: `${REPO}/blob/main/specs/lock_hs.spock`,
    reproduceCmd: 'spock prove specs/lock_hs.spock --no-cache',
  },
  {
    slug: 'proof-crdt',
    rubric: 'CRDT',
    detail: 'any N',
    scale: '116 VCs',
    spock: ok(0.37, '10 ms cached'),
    warpspec: na('n/a'),
    tlats: na('TLAPM'),
    everystate: na('n/a'),
    tlc: na('n/a'),
    quint: na('n/a'),
    summary: 'Unbounded CRDT monotonicity & convergence proof (116 VCs) proved in 370 ms.',
    specHref: `${REPO}/blob/main/specs/crdt.spock`,
    reproduceCmd: 'spock prove specs/crdt.spock --no-cache',
  },
  {
    slug: 'proof-bakery',
    rubric: 'Bakery',
    detail: 'any N',
    scale: '777 VCs',
    spock: ok(0.33, '40 ms cached'),
    warpspec: na('n/a'),
    tlats: na('TLAPM'),
    everystate: na('n/a'),
    tlc: na('n/a'),
    quint: na('n/a'),
    summary: 'Full unbounded mutual exclusion proof for Lamport Bakery (777 VCs) discharged automatically in 330 ms.',
    specHref: `${REPO}/blob/main/specs/bakery.spock`,
    reproduceCmd: 'spock prove specs/bakery.spock --no-cache',
  },
];

const NUMERIC_ROWS: readonly NumericRow[] = [
  {
    slug: 'rat-token-bucket',
    group: 'Exact Rational BFS — Spock (1w) vs. TLC hand-encoded [num, den] + GCD',
    name: 'Dual Token Bucket',
    detail: 'Rational 5/3 & 7/4',
    scale: '13,094',
    spockVal: '15.9 ms',
    baselineVal: '951.2 ms',
    baselineName: 'TLC',
    speedup: '59.8×',
    summary: 'Inline 64-bit reduced rationals eliminate manual [num, den] + GCD boilerplate, running 59.8× faster than TLC with exact state parity.',
    reproduceCmd: 'spock check examples/quorum_rational.spock --no-cache',
    bars: [
      { label: 'Spock (1w)', secs: 0.0159, ours: true },
      { label: 'TLC (1w)', secs: 0.9512 },
    ],
  },
  {
    slug: 'rat-fee-split',
    group: 'Exact Rational BFS — Spock (1w) vs. TLC hand-encoded [num, den] + GCD',
    name: 'Fee-Split Ledger',
    detail: 'Rational 3/1000',
    scale: '9,433',
    spockVal: '25.9 ms',
    spockSub: '15.0 ms (12w)',
    baselineVal: '1.53 s',
    baselineName: 'TLC',
    speedup: '59.2×',
    summary: 'Exact 3/1000 fee-split conservation checked in 25.9 ms (1w) / 15.0 ms (12w) vs 1.53 s in TLC.',
    reproduceCmd: 'spock check examples/fee_split_rational.spock --no-cache',
    bars: [
      { label: 'Spock (12w)', secs: 0.015, ours: true },
      { label: 'Spock (1w)', secs: 0.0259, ours: true },
      { label: 'TLC (1w)', secs: 1.53 },
    ],
  },
  {
    slug: 'rat-bft-quorum',
    group: 'Exact Rational BFS — Spock (1w) vs. TLC hand-encoded [num, den] + GCD',
    name: 'BFT Quorum Intersection',
    detail: 'N = 8, > 2/3',
    scale: '50,690',
    spockVal: '43.7 ms',
    baselineVal: '1.45 s',
    baselineName: 'TLC',
    speedup: '33.2×',
    summary: 'Exact Byzantine >2/3 quorum intersection over 8 nodes (50,690 states) in 43.7 ms vs 1.45 s in TLC.',
    reproduceCmd: 'spock check examples/quorum_rational.spock --no-cache',
    bars: [
      { label: 'Spock (1w)', secs: 0.0437, ours: true },
      { label: 'TLC (1w)', secs: 1.45 },
    ],
  },
  {
    slug: 'lira-fee-split',
    group: 'Unbounded Inductive Rational (LIRA) Proofs — Spock prove vs. Dafny real',
    name: 'Fee-Split Conservation',
    detail: 'unbounded LIRA',
    scale: 'inductive',
    spockVal: '22.4 ms',
    spockSub: 'cvc5: 23.2 ms',
    baselineVal: '982.4 ms',
    baselineName: 'Dafny',
    speedup: '43.9×',
    summary: 'Unbounded inductive proof over exact rationals via Z3/cvc5 real arithmetic — 43.9× faster than Dafny.',
    reproduceCmd: 'spock prove examples/fee_split_rational.spock --no-cache',
    bars: [
      { label: 'Spock prove (Z3)', secs: 0.0224, ours: true },
      { label: 'Spock prove (cvc5)', secs: 0.0232, ours: true },
      { label: 'Dafny (real)', secs: 0.9824 },
    ],
  },
  {
    slug: 'f32-thermostat',
    group: 'IEEE-754 f32 Verification — Spock check (1w) vs. CBMC float',
    name: 'Guarded f32 Thermostat',
    detail: 'safe (12 steps / inductive)',
    scale: 'safe',
    spockVal: '7.5 ms',
    spockSub: 'prove: 21.6 ms',
    baselineVal: '224.7 ms',
    baselineName: 'CBMC',
    speedup: '29.9×',
    summary: 'Strict IEEE-754 binary32 rounding, signed zero, and canonical NaN verification — 29.9× faster than CBMC.',
    reproduceCmd: 'spock check examples/thermostat_f32.spock --no-cache',
    bars: [
      { label: 'Spock check (1w)', secs: 0.0075, ours: true },
      { label: 'Spock prove (Z3)', secs: 0.0216, ours: true },
      { label: 'CBMC (float)', secs: 0.2247 },
    ],
  },
  {
    slug: 'f32-overflow-nan',
    group: 'IEEE-754 f32 Verification — Spock check (1w) vs. CBMC float',
    name: 'IEEE f32 Overflow → NaN',
    detail: 'real NaN bug',
    scale: 'bug found',
    spockVal: '7.2 ms',
    baselineVal: '259.2 ms',
    baselineName: 'CBMC',
    speedup: '36.1×',
    summary: 'Finds shortest counterexample to floating-point overflow producing NaN in 7.2 ms (36.1× faster than CBMC).',
    reproduceCmd: 'spock check examples/thermostat_f32.spock --no-cache',
    bars: [
      { label: 'Spock check (1w)', secs: 0.0072, ours: true },
      { label: 'CBMC (float)', secs: 0.2592 },
    ],
  },
  {
    slug: 'gpu-rational-3bucket',
    group: 'Metal GPU Numeric Search — Spock --gpu vs. CPU (1w)',
    name: '3-Bucket Rational',
    detail: '5/3, 7/4, 3/5 (2.95M gen)',
    scale: '499,041',
    spockVal: '151.9 ms',
    spockSub: 'GPU BFS: 76.8 ms',
    baselineVal: '361.8 ms',
    baselineName: 'CPU 1w',
    speedup: '2.38×',
    summary: 'Checked 64-bit rational arithmetic on Apple Silicon Metal GPU with transparent CPU overflow fallback.',
    reproduceCmd: 'spock check --gpu --no-cache',
    bars: [
      { label: 'Metal GPU BFS', secs: 0.0768, ours: true },
      { label: 'Spock --gpu total', secs: 0.1519, ours: true },
      { label: 'Spock CPU (1w)', secs: 0.3618 },
    ],
  },
  {
    slug: 'gpu-f32-grid',
    group: 'Metal GPU Numeric Search — Spock --gpu vs. CPU (1w)',
    name: '3-Sensor IEEE f32 Grid',
    detail: '0.5° steps (3.15M gen)',
    scale: '531,441',
    spockVal: '136.6 ms',
    spockSub: 'GPU BFS: 63.4 ms',
    baselineVal: '372.5 ms',
    baselineName: 'CPU 1w',
    speedup: '2.73×',
    summary: 'IEEE-754 f32 grid exploration on Apple Silicon Metal GPU with fast-math disabled for strict ties-to-even parity.',
    reproduceCmd: 'spock check --gpu --no-cache',
    bars: [
      { label: 'Metal GPU BFS', secs: 0.0634, ours: true },
      { label: 'Spock --gpu total', secs: 0.1366, ours: true },
      { label: 'Spock CPU (1w)', secs: 0.3725 },
    ],
  },
  {
    slug: 'relational-reachable',
    group: 'Relational Graph Fast Path — built-in bitset .reachable()',
    name: 'Reachability Test',
    detail: 'built-in bitset .reachable()',
    scale: 'relational',
    spockVal: '45.6 ms',
    baselineVal: '1.07 s',
    baselineName: '0.16 fixpoint',
    speedup: '23.5×',
    summary: 'Built-in bitset transitive reachability replaces hand-written fixpoint loops with a 23.5× speedup.',
    reproduceCmd: 'spock check specs/reachability.spock --no-cache',
    bars: [
      { label: 'Built-in .reachable()', secs: 0.0456, ours: true },
      { label: 'Manual fixpoint', secs: 1.07 },
    ],
  },
];

const fmtTime = (secs: number): string => {
  if (secs < 0.1) return `${(secs * 1000).toFixed(1)} ms`;
  if (secs < 1) return `${Math.round(secs * 1000)} ms`;
  if (secs >= 100) return `${Math.round(secs).toLocaleString('en-US')} s`;
  return `${secs.toFixed(2)} s`;
};

const fmtRatio = (slow: number, fast: number): string => {
  const r = slow / Math.max(fast, 1e-6);
  if (r >= 100) return `${Math.round(r)}×`;
  if (r >= 10) return `${r.toFixed(1).replace(/\.0$/, '')}×`;
  return `${r.toFixed(2)}×`;
};

function reproducePrompt(name: string, cmd: string, summary: string): string {
  return [
    `Reproduce the Spock v0.18.0 benchmark for "${name}":`,
    '',
    '1. Install Spock 0.18.0 (`cargo install --locked spock-cli --version 0.18.0` or `curl -fsSL https://spock.leostera.dev/install.sh | sh`).',
    '2. Clone https://github.com/leostera/spock at tag `v0.18.0`.',
    `3. Run: ${cmd}`,
    '',
    `Context: ${summary}`,
  ].join('\n');
}

/** Strict-CSP-compliant SVG horizontal comparison bar panel (zero style= attributes). */
function renderBarPanel(title: string, bars: readonly BarEntry[]): string {
  if (bars.length === 0) return '';
  const maxSecs = Math.max(...bars.map((b) => b.secs), 0.001);
  const ourBest = Math.min(...bars.filter((b) => b.ours).map((b) => b.secs), Infinity);
  const rows = bars
    .map((b) => {
      const w = Math.max(18, Math.round((b.secs / maxSecs) * 1000));
      const ratio =
        !b.ours && Number.isFinite(ourBest) && b.secs > ourBest * 1.01
          ? fmtRatio(b.secs, ourBest)
          : b.ours
            ? 'best'
            : '—';
      const fillCls = b.ours ? 'umatrix-svg-fill is-ours' : 'umatrix-svg-fill is-other';
      const ratioCls = b.ours ? 'umatrix-pct-ratio is-ours' : 'umatrix-pct-ratio';
      return `<div class="umatrix-pct-row">
        <span class="umatrix-pct-key">${esc(b.label)}</span>
        <svg class="umatrix-pct-svg" viewBox="0 0 1000 10" preserveAspectRatio="none" aria-hidden="true">
          <rect class="umatrix-svg-track" x="0" y="0" width="1000" height="10" rx="5"></rect>
          <rect class="${fillCls}" x="0" y="0" width="${w}" height="10" rx="5"></rect>
        </svg>
        <span class="umatrix-pct-nums">${esc(fmtTime(b.secs))}</span>
        <span class="${ratioCls}">${esc(ratio)}</span>
      </div>`;
    })
    .join('\n');

  return `<div class="umatrix-viz-box">
    <div class="umatrix-viz-head">
      <span class="umatrix-subhead">${esc(title)}</span>
      <span class="umatrix-viz-legend"><i class="is-ours"></i> Spock <i class="is-other"></i> Baseline</span>
    </div>
    <div class="umatrix-pct-list">${rows}</div>
  </div>`;
}

function renderDrawer(opts: {
  slug: string;
  colspan: number;
  open: boolean;
  summary: string;
  specHref?: string;
  specLabel?: string;
  reproduceCmd: string;
  reproduceName: string;
  facts: readonly { readonly label: string; readonly value: string; readonly good?: boolean }[];
  barsTitle?: string;
  bars?: readonly BarEntry[];
}): string {
  const shareUrl = `https://spock.leostera.dev/benchmarks/${opts.slug}`;
  const prompt = reproducePrompt(opts.reproduceName, opts.reproduceCmd, opts.summary);
  const factsHtml = opts.facts
    .map(
      (f) => `<div class="umatrix-fact">
        <span>${esc(f.label)}</span>
        <strong${f.good ? ' class="is-good"' : ''}>${esc(f.value)}</strong>
      </div>`,
    )
    .join('');

  return `<tr class="umatrix-detail-row" id="detail-${esc(opts.slug)}"${opts.open ? '' : ' hidden'}>
    <td colspan="${opts.colspan}">
      <div class="umatrix-card">
        <div class="umatrix-card-top">
          <p class="umatrix-card-summary">${esc(opts.summary)}</p>
          <div class="umatrix-card-actions">
            ${
              opts.specHref
                ? `<a class="umatrix-card-btn is-primary" href="${esc(opts.specHref)}" target="_blank" rel="noreferrer">${esc(opts.specLabel ?? 'Source')} ↗</a>`
                : ''
            }
            <button type="button" class="umatrix-card-btn" data-copy="${esc(prompt)}" data-toast="Reproduction prompt copied">Reproduce</button>
            <button type="button" class="umatrix-card-btn" data-copy="${esc(shareUrl)}" data-toast="Copied /benchmarks/${esc(opts.slug)}">Copy link</button>
          </div>
        </div>
        <div class="umatrix-facts">${factsHtml}</div>
        ${opts.bars && opts.bars.length > 0 ? renderBarPanel(opts.barsTitle ?? 'Wall-clock comparison (lower is better)', opts.bars) : ''}
        <div class="umatrix-card-foot">
          <span class="umatrix-card-env">Apple M4 Pro · 12 workers · 16-core Metal GPU · 48 GB RAM</span>
          <code class="umatrix-cmd">${esc(opts.reproduceCmd)}</code>
        </div>
      </div>
    </td>
  </tr>`;
}

function renderCell(cell: Cell, bestSecs: number | null): string {
  if (cell.kind === 'ok') {
    const isBest = !cell.excludedFromBest && bestSecs !== null && cell.secs === bestSecs;
    const sub = cell.sub ? `<span class="bm-sub">${esc(cell.sub)}</span>` : '';
    return `<td class="bm-cell bm-ok${isBest ? ' bm-best' : ''}"><span class="bm-val">${esc(fmtTime(cell.secs))}</span>${sub}</td>`;
  }
  if (cell.kind === 'err') {
    return `<td class="bm-cell bm-err"><span class="bm-val">${esc(cell.label)}</span></td>`;
  }
  return `<td class="bm-cell bm-na"><span class="bm-val">${esc(cell.label ?? '—')}</span></td>`;
}

function renderMatrixRow(row: MatrixRow, openSlug: string | null): string {
  const cells = [row.spock, row.warpspec, row.tlats, row.everystate, row.tlc, row.quint];
  const names = ['Spock', 'warpspec', 'tla-ts', 'everystate', 'TLC', 'Quint'] as const;
  const okSecs = cells.flatMap((c) => (c.kind === 'ok' && !c.excludedFromBest ? [c.secs] : []));
  const best = okSecs.length > 0 ? Math.min(...okSecs) : null;
  const isOpen = openSlug === row.slug;
  const bars: BarEntry[] = cells.flatMap((c, i) =>
    c.kind === 'ok' && !c.excludedFromBest ? [{ label: names[i]!, secs: c.secs, ours: i === 0 }] : [],
  );

  return `<tr class="umatrix-row${isOpen ? ' is-open' : ''}" data-bench-slug="${esc(row.slug)}" aria-controls="detail-${esc(row.slug)}" aria-expanded="${isOpen}" tabindex="0">
    <th scope="row">
      <div class="umatrix-sut">
        <span class="umatrix-sut-copy">
          <span class="bm-name">${esc(row.rubric)}</span>
          <span class="bm-detail">${esc(row.detail)}</span>
        </span>
        <span class="umatrix-chev${isOpen ? ' is-open' : ''}" aria-hidden="true">▾</span>
      </div>
    </th>
    <td class="bm-scale">${esc(row.scale)}</td>
    ${cells.map((c) => renderCell(c, best)).join('')}
  </tr>
  ${renderDrawer({
    slug: row.slug,
    colspan: 8,
    open: isOpen,
    summary: row.summary,
    specHref: row.specHref,
    specLabel: 'Spec source',
    reproduceCmd: row.reproduceCmd,
    reproduceName: `${row.rubric} (${row.detail})`,
    facts: [
      { label: 'Exact states / VCs', value: row.scale },
      { label: 'State parity', value: '100% exact · 0 collisions', good: true },
      { label: 'Spock time', value: row.spock.kind === 'ok' ? fmtTime(row.spock.secs) : '—', good: true },
    ],
    barsTitle: 'Checker wall time (lower is better)',
    bars,
  })}`;
}

function renderArenaTable(openSlug: string | null): string {
  const rowsHtml = ARENA_ROWS.map((row) => {
    const isOpen = openSlug === row.slug;
    return `<tr class="umatrix-row${isOpen ? ' is-open' : ''}" data-bench-slug="${esc(row.slug)}" aria-controls="detail-${esc(row.slug)}" aria-expanded="${isOpen}" tabindex="0">
      <th scope="row">
        <div class="umatrix-sut">
          <span class="umatrix-kind is-${row.kind}">${row.kind === 'arena' ? '158' : '1W'}</span>
          <span class="umatrix-sut-copy">
            <span class="bm-name">${esc(row.name)}</span>
            <span class="bm-detail">${esc(row.detail)}</span>
          </span>
          <span class="umatrix-chev${isOpen ? ' is-open' : ''}" aria-hidden="true">▾</span>
        </div>
      </th>
      <td><span class="umatrix-ok">✓ ${esc(row.parity)}</span></td>
      <td class="bm-scale">${esc(row.states)}</td>
      <td>
        <div class="umatrix-cell">
          <span class="umatrix-headline${row.metric1.neutral ? ' is-neutral' : ''}">${esc(row.metric1.headline)}</span>
          <span class="umatrix-pair"><span class="umatrix-before">${esc(row.metric1.before)}</span><span class="umatrix-arrow">→</span><span class="umatrix-after">${esc(row.metric1.after)}</span></span>
        </div>
      </td>
      <td>
        <div class="umatrix-cell">
          <span class="umatrix-headline${row.metric2.neutral ? ' is-neutral' : ''}">${esc(row.metric2.headline)}</span>
          <span class="umatrix-pair"><span class="umatrix-before">${esc(row.metric2.before)}</span><span class="umatrix-arrow">→</span><span class="umatrix-after">${esc(row.metric2.after)}</span></span>
        </div>
      </td>
    </tr>
    ${renderDrawer({
      slug: row.slug,
      colspan: 5,
      open: isOpen,
      summary: row.summary,
      specHref: row.specHref,
      specLabel: row.specLabel,
      reproduceCmd: row.reproduceCmd,
      reproduceName: row.name,
      facts: [
        { label: 'Scope', value: row.states },
        { label: 'TLC parity', value: row.parity, good: true },
        { label: 'Mode', value: row.mode },
      ],
      barsTitle: row.kind === 'arena' ? '158-spec total time (lower is better)' : 'Spock v0.18 vs v0.17 (1w CPU)',
      bars: row.bars,
    })}`;
  }).join('\n');

  return `<div class="table-card bm-wrap">
    <table class="bm-table umatrix-table">
      <thead>
        <tr>
          <th scope="col">Benchmark</th>
          <th scope="col">Correctness</th>
          <th scope="col" class="bm-scale-head">States / Scope</th>
          <th scope="col" class="bm-ours-head">Speedup (Auto / v0.18)</th>
          <th scope="col">1-Worker / Delta</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  </div>`;
}

function renderNumericTable(openSlug: string | null): string {
  const groups = new Map<string, NumericRow[]>();
  for (const r of NUMERIC_ROWS) {
    const arr = groups.get(r.group) ?? [];
    arr.push(r);
    groups.set(r.group, arr);
  }
  const tbody = [...groups.entries()]
    .map(([title, rows]) => {
      const rendered = rows
        .map((r) => {
          const isOpen = openSlug === r.slug;
          return `<tr class="umatrix-row${isOpen ? ' is-open' : ''}" data-bench-slug="${esc(r.slug)}" aria-controls="detail-${esc(r.slug)}" aria-expanded="${isOpen}" tabindex="0">
            <th scope="row">
              <div class="umatrix-sut">
                <span class="umatrix-sut-copy">
                  <span class="bm-name">${esc(r.name)}</span>
                  <span class="bm-detail">${esc(r.detail)}</span>
                </span>
                <span class="umatrix-chev${isOpen ? ' is-open' : ''}" aria-hidden="true">▾</span>
              </div>
            </th>
            <td class="bm-scale">${esc(r.scale)}</td>
            <td class="bm-cell bm-ok bm-best"><span class="bm-val">${esc(r.spockVal)}</span>${r.spockSub ? `<span class="bm-sub">${esc(r.spockSub)}</span>` : ''}</td>
            <td class="bm-cell bm-ok"><span class="bm-val">${esc(r.baselineVal)}</span><span class="bm-sub">${esc(r.baselineName)}</span></td>
            <td class="bm-cell bm-ok bm-best"><span class="bm-val">${esc(r.speedup)}</span></td>
          </tr>
          ${renderDrawer({
            slug: r.slug,
            colspan: 5,
            open: isOpen,
            summary: r.summary,
            specHref: `${REPO}/blob/main/bench/results/numbers.json`,
            specLabel: 'Results JSON',
            reproduceCmd: r.reproduceCmd,
            reproduceName: r.name,
            facts: [
              { label: 'States / Mode', value: r.scale },
              { label: 'Spock', value: r.spockVal, good: true },
              { label: 'Speedup', value: r.speedup, good: true },
            ],
            barsTitle: 'Wall-clock comparison (lower is better)',
            bars: r.bars,
          })}`;
        })
        .join('\n');
      return `<tr class="bm-group-row"><th colspan="5" scope="colgroup">${esc(title)}</th></tr>\n${rendered}`;
    })
    .join('\n');

  return `<div class="table-card bm-wrap">
    <table class="bm-table umatrix-table">
      <thead>
        <tr>
          <th scope="col">Numeric &amp; GPU Benchmark</th>
          <th scope="col" class="bm-scale-head">States / Mode</th>
          <th scope="col" class="bm-ours-head">spock</th>
          <th scope="col">Baseline</th>
          <th scope="col">Speedup</th>
        </tr>
      </thead>
      <tbody>${tbody}</tbody>
    </table>
  </div>`;
}

type SuiteId = 'arena' | 'matrix' | 'proofs' | 'numeric';

function suiteForSlug(slug: string | null): SuiteId | null {
  if (!slug) return null;
  if (ARENA_ROWS.some((r) => r.slug === slug)) return 'arena';
  if (MATRIX_GROUPS.some((g) => g.rows.some((r) => r.slug === slug))) return 'matrix';
  if (PROOF_ROWS.some((r) => r.slug === slug)) return 'proofs';
  if (NUMERIC_ROWS.some((r) => r.slug === slug)) return 'numeric';
  return null;
}

export function isKnownBenchmarkSlug(slug: string): boolean {
  return suiteForSlug(slug) !== null;
}

export function benchmarksPage(openSlug: string | null = null): string {
  const initialSuite: SuiteId = suiteForSlug(openSlug) ?? 'arena';
  const suites: readonly { readonly id: SuiteId; readonly label: string }[] = [
    { id: 'arena', label: '158-Spec Arena & v0.18' },
    { id: 'matrix', label: 'Multi-Checker Matrix' },
    { id: 'proofs', label: 'Unbounded Proofs' },
    { id: 'numeric', label: 'Numeric & GPU' },
  ];

  const matrixTbody = MATRIX_GROUPS.map(
    (g) => `<tr class="bm-group-row"><th colspan="8" scope="colgroup">${esc(g.title)}</th></tr>
    ${g.rows.map((r) => renderMatrixRow(r, openSlug)).join('\n')}`,
  ).join('\n');

  const proofsTbody = `<tr class="bm-group-row"><th colspan="8" scope="colgroup">Unbounded inductive proofs (any N · spock prove)</th></tr>
    ${PROOF_ROWS.map((r) => renderMatrixRow(r, openSlug)).join('\n')}`;

  const tabsHtml = suites
    .map((s) => {
      const active = s.id === initialSuite;
      return `<button type="button" class="umatrix-rt-btn" role="tab" id="bm-tab-${s.id}" aria-controls="bm-panel-${s.id}" aria-selected="${active}" tabindex="${active ? 0 : -1}">${esc(s.label)}</button>`;
    })
    .join('\n          ');

  return pageShell({
    active: 'benchmarks',
    title: 'Benchmarks — spock',
    ogUrl: openSlug ? `https://spock.leostera.dev/benchmarks/${openSlug}` : 'https://spock.leostera.dev/benchmarks',
    description:
      'Interactive benchmark matrix comparing Spock v0.18 (#1 on the 158-spec TLA+ Arena), ttla, warpspec, tla-ts, everystate, TLC, and Quint on Apple M4 Pro.',
    body: [
      pageHero({
        id: 'bench-title',
        title: 'Benchmarks',
        ledeHtml: `Switch suites or click any row to inspect exact state counts, comparison bars, and one-click reproduction commands. Measured on Apple M4 Pro (12 workers, 16-core Metal GPU, zero lossy fingerprints), backed by <a class="inline-link" href="${REPO}/blob/main/bench/results/v0.18-arena.json"><code>v0.18-arena.json</code></a>, <a class="inline-link" href="${REPO}/blob/main/bench/results/v0.17-vs-v0.18.json"><code>v0.17-vs-v0.18.json</code></a>, and <a class="inline-link" href="${REPO}/blob/main/bench/results/2026-12-10-checkers.json"><code>2026-12-10-checkers.json</code></a>.`,
        extraHtml: `<div class="bm-legend" aria-label="Cell legend">
        <span class="bm-pill bm-pill-ok">Passed (exact states · click any row)</span>
        <span class="bm-pill bm-pill-err">Timeout (&gt;2m) / error</span>
        <span class="bm-pill bm-pill-na">Unsupported / no port</span>
      </div>`,
      }),
      sectionBand({
        label: 'Interactive benchmark matrix',
        content: `<div class="umatrix-shell" data-umatrix>
          <div class="umatrix-toolbar">
            <div class="umatrix-runtime-seg" role="tablist" aria-label="Benchmark suites">
              ${tabsHtml}
            </div>
          </div>

          <div id="bm-panel-arena" role="tabpanel" aria-labelledby="bm-tab-arena"${initialSuite === 'arena' ? '' : ' hidden'}>
            ${renderArenaTable(openSlug)}
          </div>

          <div id="bm-panel-matrix" role="tabpanel" aria-labelledby="bm-tab-matrix"${initialSuite === 'matrix' ? '' : ' hidden'}>
            <div class="table-card bm-wrap">
              <table class="bm-table umatrix-table">
                <thead>
                  <tr>
                    <th scope="col">Rubric</th>
                    <th scope="col" class="bm-scale-head">States</th>
                    <th scope="col" class="bm-ours-head">spock</th>
                    <th scope="col">warpspec</th>
                    <th scope="col">tla-ts</th>
                    <th scope="col">everystate</th>
                    <th scope="col">TLC</th>
                    <th scope="col">Quint</th>
                  </tr>
                </thead>
                <tbody>${matrixTbody}</tbody>
              </table>
            </div>
          </div>

          <div id="bm-panel-proofs" role="tabpanel" aria-labelledby="bm-tab-proofs"${initialSuite === 'proofs' ? '' : ' hidden'}>
            <div class="table-card bm-wrap">
              <table class="bm-table umatrix-table">
                <thead>
                  <tr>
                    <th scope="col">Rubric</th>
                    <th scope="col" class="bm-scale-head">VCs</th>
                    <th scope="col" class="bm-ours-head">spock</th>
                    <th scope="col">warpspec</th>
                    <th scope="col">tla-ts</th>
                    <th scope="col">everystate</th>
                    <th scope="col">TLC</th>
                    <th scope="col">Quint</th>
                  </tr>
                </thead>
                <tbody>${proofsTbody}</tbody>
              </table>
            </div>
          </div>

          <div id="bm-panel-numeric" role="tabpanel" aria-labelledby="bm-tab-numeric"${initialSuite === 'numeric' ? '' : ' hidden'}>
            ${renderNumericTable(openSlug)}
          </div>
        </div>`,
      }),
    ].join('\n\n'),
  });
}
