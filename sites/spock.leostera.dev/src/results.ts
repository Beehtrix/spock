/**
 * Measured benchmark numbers for spock.leostera.dev (Apple M4 Pro, 12 workers / Metal GPU):
 * post-COI/POR default runs from bench/results/2026-12-10-checkers.json plus RFD0010 GPU
 * and proof timings (spock, spock --gpu, warpspec, everystate, tla-ts, TLC, Quint).
 */
import { esc } from './html.ts';

const CHECKERS = ['TLC', 'everystate', 'spock', 'spock --gpu'] as const;

interface Compared {
  name: string;
  model: string;
  states: string;
  secs: (number | null)[];
}

const COMPARED: Compared[] = [
  { name: 'bakery', model: 'two_procs', states: '655,200', secs: [5.33, 2.23, 0.239, null] },
  { name: 'lamport_mutex', model: 'three_procs', states: '724,274', secs: [4.15, 1.14, 0.37, 0.108] },
  { name: 'paxos_commit', model: 'two_rms', states: '1,321,761', secs: [21.56, 4.84, 1.093, 0.14] },
  { name: 'cf1s_folklore', model: 'four_procs', states: '2,057,174', secs: [30.9, 6.52, 1.01, null] },
  { name: 'boulanger', model: 'three_procs', states: '7,866,982', secs: [34.87, 29.11, 2.328, null] },
  { name: 'slush', model: 'medium', states: '9,886,336', secs: [45.02, 18.03, 3.475, null] },
  { name: 'dijkstra_mutex', model: 'four', states: '33,288,512', secs: [null, 36.27, 7.745, 0.298] },
];

const fmtTime = (secs: number): string => {
  if (secs < 1) return `${Math.round(secs * 1000)} ms`;
  if (secs >= 100) return `${Math.round(secs).toLocaleString('en-US')} s`;
  return `${secs.toFixed(2)} s`;
};

function buildNiceAxis(rawMax: number): { axisMax: number; ticks: number[] } {
  const target = rawMax * 1.1;
  const roughStep = target / 3;
  const pow = 10 ** Math.floor(Math.log10(Math.max(roughStep, 1e-6)));
  const candidates = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].map((m) => m * pow);
  const step = candidates.find((c) => c >= roughStep) ?? 10 * pow;
  const count = Math.max(3, Math.ceil(target / step));
  const axisMax = step * count;
  const ticks: number[] = [];
  for (let i = 0; i <= count; i++) ticks.push(Number((i * step).toFixed(4)));
  return { axisMax, ticks };
}

function fmtTick(v: number, isLast: boolean): string {
  const num = Number.isInteger(v)
    ? v.toLocaleString('en-US')
    : v.toFixed(1).replace(/\.0$/, '');
  return isLast ? `${num} s` : num;
}

interface HeroBar {
  checker: string;
  secs: number;
  kind: 'spock' | 'gpu' | 'other';
}

interface HeroTab {
  id: string;
  label: string;
  title: string;
  states: string;
  bars: HeroBar[];
}

const HERO_TABS: HeroTab[] = [
  {
    id: 'arena-158',
    label: '158-Spec Arena',
    title: 'TLA+ Arena Real-Specs (158/158 exact TLC parity)',
    states: '158 real specs · auto workers',
    bars: [
      { checker: 'spock 0.18', secs: 21.33, kind: 'spock' },
      { checker: 'ttla 0.12', secs: 23.86, kind: 'other' },
    ],
  },
  {
    id: 'two-phase',
    label: 'TwoPhase',
    title: 'Two-Phase Commit (9 RMs)',
    states: '10,340,352 states',
    bars: [
      { checker: 'spock', secs: 0.136, kind: 'spock' },
      { checker: 'warpspec', secs: 0.168, kind: 'other' },
      { checker: 'tla-ts', secs: 7.867, kind: 'other' },
      { checker: 'everystate', secs: 15.776, kind: 'other' },
      { checker: 'TLC', secs: 49.518, kind: 'other' },
      { checker: 'Quint', secs: 107.958, kind: 'other' },
    ],
  },
  {
    id: 'tcommit',
    label: 'TCommit',
    title: 'Transaction Commit (14 RMs)',
    states: '4,799,352 states',
    bars: [
      { checker: 'spock', secs: 0.088, kind: 'spock' },
      { checker: 'warpspec', secs: 0.268, kind: 'other' },
      { checker: 'tla-ts', secs: 12.987, kind: 'other' },
      { checker: 'Quint', secs: 36.986, kind: 'other' },
      { checker: 'TLC', secs: 45.249, kind: 'other' },
      { checker: 'everystate', secs: 79.57, kind: 'other' },
    ],
  },
  {
    id: 'readwrite',
    label: 'ReadWrite',
    title: 'Readers-Writers (4 actors)',
    states: '2,192,020 states',
    bars: [
      { checker: 'spock', secs: 0.214, kind: 'spock' },
      { checker: 'warpspec', secs: 0.254, kind: 'other' },
      { checker: 'tla-ts', secs: 1.179, kind: 'other' },
      { checker: 'TLC', secs: 6.33, kind: 'other' },
      { checker: 'everystate', secs: 8.607, kind: 'other' },
      { checker: 'Quint', secs: 22.973, kind: 'other' },
    ],
  },
  {
    id: 'tokenring',
    label: 'TokenRing',
    title: 'EWD426 Token Ring (7 nodes)',
    states: '823,543 states',
    bars: [
      { checker: 'spock', secs: 0.115, kind: 'spock' },
      { checker: 'everystate', secs: 0.426, kind: 'other' },
      { checker: 'tla-ts', secs: 0.803, kind: 'other' },
      { checker: 'TLC', secs: 1.745, kind: 'other' },
      { checker: 'warpspec', secs: 3.577, kind: 'other' },
      { checker: 'Quint', secs: 7.189, kind: 'other' },
    ],
  },
];

/** AlloyKit-style shared-scale animated benchmark chart (zero height shift across tabs). */
export function heroBenchChart(): string {
  const tabButtons = HERO_TABS.map(
    (t, i) =>
      `<button type="button" class="hero-chart-tab" role="tab" id="hchart-tab-${t.id}" aria-controls="hchart-${t.id}" aria-selected="${i === 0}" tabindex="${i === 0 ? 0 : -1}">${esc(t.label)}</button>`,
  ).join('\n        ');

  const panels = HERO_TABS.map((t, i) => {
    const rawMax = Math.max(...t.bars.map((b) => b.secs));
    const { axisMax, ticks } = buildNiceAxis(rawMax);
    const spockBest = Math.min(...t.bars.filter((b) => b.kind !== 'other').map((b) => b.secs));
    const slowest = rawMax;

    const rows = t.bars
      .map((b) => {
        const w = Math.max(14, (b.secs / axisMax) * 1000);
        const ratio = slowest / b.secs;
        const showBadge = b.kind !== 'other' && b.secs === spockBest && ratio >= 2;
        const badge = ratio >= 10 ? `${Math.round(ratio)}×` : `${ratio.toFixed(1)}×`;
        const fillClass =
          b.kind === 'gpu'
            ? 'bench-fill is-gpu'
            : b.kind === 'spock'
              ? 'bench-fill is-spock'
              : 'bench-fill is-other';
        const rowClass = `hero-bar-row is-done${b.kind !== 'other' ? ' is-ours' : ''}`;
        return `<div class="${rowClass}" data-bench-row data-secs="${b.secs}" data-axis-max="${axisMax}" data-max-secs="${slowest}">
            <div class="hero-bar-label"><span class="hero-bar-done" aria-hidden="true">✓</span><strong>${esc(b.checker)}</strong></div>
            <div class="hero-bar-track">
              <svg class="bench-bar-svg" viewBox="0 0 1000 22" preserveAspectRatio="none" aria-hidden="true">
                <rect class="bench-track-bg" x="0" y="0" width="1000" height="22" rx="4"/>
                <rect class="${fillClass}" data-bar-rect x="0" y="0" width="${w.toFixed(1)}" height="22" rx="4" data-target-w="${w.toFixed(1)}"/>
              </svg>
            </div>
            <span class="hero-bar-val">
              <span data-bar-val>${esc(fmtTime(b.secs))}</span>${showBadge ? `<em class="hero-speedup" data-bar-badge>${esc(badge)}</em>` : ''}
            </span>
          </div>`;
      })
      .join('\n          ');

    const axisTicks = ticks
      .map((tick, idx) => `<span>${esc(fmtTick(tick, idx === ticks.length - 1))}</span>`)
      .join('');

    return `<div class="hero-chart-body" role="tabpanel" id="hchart-${t.id}" aria-labelledby="hchart-tab-${t.id}"${i === 0 ? '' : ' hidden'}>
        <div>
          <div class="hero-chart-head">
            <div>
              <h2>${esc(t.title)}</h2>
              <p>${esc(t.states)}</p>
            </div>
            <button type="button" class="hero-replay-btn" data-bench-replay aria-label="Replay ${esc(t.title)} benchmark">▶ replay</button>
          </div>
          <div class="hero-bar-list">
            ${rows}
          </div>
        </div>
        <div class="hero-axis-row" aria-hidden="true">
          <span></span>
          <div class="bench-axis-ticks">${axisTicks}</div>
          <span></span>
        </div>
      </div>`;
  }).join('\n      ');

  return `<div class="hero-chart" data-hero-chart>
      <div class="hero-chart-tabs" role="tablist" aria-label="Benchmark protocol">
        ${tabButtons}
      </div>
      <div class="hero-chart-panels">
        ${panels}
      </div>
      <div class="hero-chart-foot">
        <span class="hero-chart-meta">Apple M4 Pro · 12 workers</span>
        <a class="hero-repro-link" href="/benchmarks">All benchmarks →</a>
      </div>
    </div>`;
}

function barRow(checker: string, secs: number, slowest: number, best: boolean): string {
  const ours = checker.startsWith('spock');
  const width = Math.max(1.5, (100 * secs) / slowest);
  const cls = `bar-row${ours ? ' ours' : ''}${best ? ' best' : ''}`;
  return `<div class="${cls}">
          <span class="bar-checker">${esc(checker)}</span>
          <svg class="bar-track" viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true"><rect class="bar-fill" width="${width.toFixed(2)}" height="10"/></svg>
          <span class="bar-time">${esc(fmtTime(secs))}</span>
        </div>`;
}

/** Every checker we have numbers for, stacked on each spec. */
export function compareCard(): string {
  const groups = COMPARED.map((r) => {
    const known = r.secs.flatMap((x, i) => (x === null ? [] : [{ checker: CHECKERS[i] ?? '', secs: x }]));
    const slowest = Math.max(...known.map((k) => k.secs));
    const best = Math.min(...known.map((k) => k.secs));
    const rows = known.map((k) => barRow(k.checker, k.secs, slowest, k.secs === best)).join('\n        ');
    return `<div class="bar-group" role="group" aria-label="${esc(r.name)}">
        <div class="bar-head"><b>${esc(r.name)}</b> <small>${esc(r.model)} · ${esc(r.states)} states</small></div>
        ${rows}
      </div>`;
  }).join('\n      ');
  return `<figure class="compare">
    <figcaption><span class="compare-title">Exact-state search</span><span class="compare-sub">Apple M4 Pro · 12 workers</span></figcaption>
    <div class="bar-groups">
      ${groups}
    </div>
  </figure>`;
}

interface Row {
  name: string;
  detail: string;
  cells: string[];
}

function table(head: string[], us: number[], rows: Row[], label: string): string {
  const cls = (i: number): string => (us[0] === i ? ' us' : us.includes(i) ? ' us-soft' : '');
  const th = head
    .map((h, i) => (i === 0 ? `<th scope="col">${esc(h)}</th>` : `<th scope="col" class="num${cls(i)}">${esc(h)}</th>`))
    .join('');
  const body = rows
    .map(
      (r) =>
        `<tr><th scope="row">${esc(r.name)}<small>${esc(r.detail)}</small></th>${r.cells
          .map((c, i) => `<td class="num${cls(i + 1)}">${esc(c)}</td>`)
          .join('')}</tr>`,
    )
    .join('\n');
  return `<div class="scroll"><table aria-label="${esc(label)}"><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table></div>`;
}

/** GPU: breadth-first search time, with the same run's end-to-end time in parentheses. */
export const gpuTable = (): string =>
  table(
    ['Model', 'States', 'TLC', 'warpspec', 'spock · M4 Pro', 'spock · RTX 2080 Ti'],
    [4, 5],
    [
      { name: 'paxos_commit', detail: 'two_rms', cells: ['1,321,761', '21.56 s', '0.27 s', '0.14 s', '0.39 s'] },
      { name: 'two_phase', detail: '9 RMs', cells: ['10,340,352', '49.52 s', '0.17 s', '0.17 s', '—'] },
      { name: 'ewd998', detail: 'N = 4', cells: ['248,006,200', '401.5 s', '37.75 s', '1.65 s', '1.24 s'] },
      { name: 'key_value_store', detail: 'k2v2t4', cells: ['343,576,953', '—', '—', '4.54 s', '3.21 s'] },
      { name: 'lamport_mutex', detail: 'N = 4', cells: ['561,679,480', '1,824 s', '72.33 s', '17.86 s', 'OOM'] },
    ],
    'GPU breadth-first search time',
  );

/** Proofs: every obligation, cold and from the cache. */
export const proveTable = (): string =>
  table(
    ['Model', 'Obligations', 'Cold', 'Cached'],
    [2, 3],
    [
      { name: 'tcommit', detail: 'three_rms', cells: ['5', '0.02 s', '0.01 s'] },
      { name: 'lock_hs', detail: 'two_procs', cells: ['115', '0.13 s', '0.01 s'] },
      { name: 'simple', detail: 'five', cells: ['48', '0.11 s', '0.03 s'] },
      { name: 'crdt', detail: 'mc', cells: ['116', '0.37 s', '0.01 s'] },
      { name: 'bakery', detail: 'two_procs', cells: ['777', '0.33 s', '0.04 s'] },
    ],
    'spock prove time',
  );
