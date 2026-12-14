/**
 * The spock.leostera.dev landing page — focused split-hero with animated benchmark chart,
 * official ecosystem strip, and the end-to-end verification loop.
 */
import { BUGHUNT_CATALOG, bughuntHeadlineCount, featuredBugs } from './bughunt.ts';
import { esc } from './html.ts';
import { onboardPrompt } from './onboarding.ts';
import { heroBenchChart } from './results.ts';
import { paintTerminal, STEPS } from './sessions.ts';
import { pageShell } from './ui.ts';

const AGENTS = ['claude', 'codex', 'opencode', 'pi'];

interface EcosystemLogo {
  name: string;
  logo: string;
  mono?: boolean;
}

const WORKS_WITH: EcosystemLogo[] = [
  { name: 'Vitest', logo: 'vitest.svg' },
  { name: 'TypeScript', logo: 'typescript.svg' },
  { name: 'Rust', logo: 'rust.svg', mono: true },
  { name: 'Cloudflare', logo: 'cloudflare.svg' },
  { name: 'Go', logo: 'go.svg' },
  { name: 'pytest', logo: 'pytest.svg' },
  { name: 'Jest', logo: 'jest.svg' },
  { name: 'Ruby', logo: 'ruby.svg' },
  { name: 'Elixir', logo: 'elixir.svg' },
  { name: 'Erlang', logo: 'erlang.svg' },
  { name: 'Gleam', logo: 'gleam.svg' },
  { name: 'Kotlin', logo: 'kotlin.svg' },
  { name: 'Swift', logo: 'swift.svg' },
  { name: 'C#', logo: 'csharp.svg' },
];

function worksWithStrip(): string {
  const group = WORKS_WITH.map(
    (item) =>
      `<span class="works-with-item"><img class="works-with-logo${item.mono ? ' is-mono' : ''}" src="/logos/${item.logo}" width="20" height="20" alt="" loading="lazy"><span>${esc(item.name)}</span></span>`,
  ).join('\n          ');
  return `<section class="works-with" aria-label="Works with your toolchain">
  <div class="container works-with-inner">
    <span class="works-with-label">WORKS WITH</span>
    <div class="works-with-viewport">
      <div class="works-with-track">
        <div class="works-with-group">
          ${group}
        </div>
        <div class="works-with-group" aria-hidden="true">
          ${group}
        </div>
      </div>
    </div>
  </div>
</section>`;
}

function onboardBlock(): string {
  const marks = AGENTS.map((a) => `<img src="/logos/${a}.svg" width="20" height="20" alt="">`).join('');
  return `<div class="install-block">
      <div class="hero-actions">
        <button class="onboard-btn" type="button" data-copy="${esc(onboardPrompt)}" data-toast="Prompt copied — paste it into your agent">
          <span>Onboard your agent</span>
          <span class="marks" aria-hidden="true">${marks}</span>
        </button>
      </div>
    </div>`;
}

function verificationLoop(): string {
  const buttons = STEPS.map((s, i) => {
    const selected = i === 0;
    const num = `<span class="n">${String(i + 1).padStart(2, '0')}</span>`;
    return `<button type="button" role="tab" id="loop-tab-${s.id}" aria-controls="loop-panel-${s.id}" aria-selected="${selected}" tabindex="${selected ? 0 : -1}">
          ${num}<span class="step-copy"><b>${esc(s.name)}</b><span class="step-desc">${esc(s.summary)}</span></span>
        </button>`;
  }).join('\n        ');

  const panels = STEPS.map(
    (s, i) => `<figure class="panel terminal" role="tabpanel" id="loop-panel-${s.id}" aria-labelledby="loop-tab-${s.id}"${i === 0 ? '' : ' hidden'}>
          <div class="chrome" aria-hidden="true"><i></i><i></i><i></i><span>specs/tcommit.spock</span></div>
          <pre tabindex="0">${paintTerminal(s.text)}</pre>
        </figure>`,
  ).join('\n        ');

  return `<div class="turn">
      <div class="steps" role="tablist" aria-label="Verification loop" aria-orientation="vertical">
        ${buttons}
      </div>
      <div class="screen">
        ${panels}
      </div>
    </div>`;
}

interface CompareCell {
  readonly mark: 'yes' | 'partial' | 'no';
  readonly note?: string;
}

interface CompareRow {
  readonly feature: string;
  readonly href?: string;
  readonly spock: CompareCell;
  readonly tlaplus: CompareCell;
  readonly quint: CompareCell;
  readonly warpspec: CompareCell;
  readonly everystate: CompareCell;
  readonly tlats: CompareCell;
  readonly lemmascript: CompareCell;
}

const COMPARE_ROWS: readonly CompareRow[] = [
  {
    feature: 'Static type system',
    href: '/features#types',
    spock: { mark: 'yes', note: 'typed TLA' },
    tlaplus: { mark: 'no', note: 'untyped' },
    quint: { mark: 'yes' },
    warpspec: { mark: 'no', note: 'TLA+' },
    everystate: { mark: 'no', note: 'TLA+' },
    tlats: { mark: 'yes', note: 'TS' },
    lemmascript: { mark: 'yes', note: 'TS' },
  },
  {
    feature: 'CPU & GPU model checking',
    href: '/benchmarks',
    spock: { mark: 'yes', note: 'JIT + Metal/CUDA' },
    tlaplus: { mark: 'partial', note: 'CPU (JVM)' },
    quint: { mark: 'partial', note: 'CPU / Apalache' },
    warpspec: { mark: 'yes', note: 'JIT + Metal' },
    everystate: { mark: 'partial', note: 'CPU / WASM' },
    tlats: { mark: 'partial', note: 'CPU (JS)' },
    lemmascript: { mark: 'no' },
  },
  {
    feature: 'Linear time (LTL + WF/SF)',
    href: '/features#ltl',
    spock: { mark: 'yes' },
    tlaplus: { mark: 'yes' },
    quint: { mark: 'partial', note: 'Apalache' },
    warpspec: { mark: 'partial', note: 'safety' },
    everystate: { mark: 'yes' },
    tlats: { mark: 'yes' },
    lemmascript: { mark: 'no' },
  },
  {
    feature: 'Past time (once, since)',
    href: '/features#past',
    spock: { mark: 'yes' },
    tlaplus: { mark: 'no', note: 'ghost vars' },
    quint: { mark: 'no' },
    warpspec: { mark: 'no' },
    everystate: { mark: 'no' },
    tlats: { mark: 'no' },
    lemmascript: { mark: 'no' },
  },
  {
    feature: 'Step-bounded (within(k))',
    href: '/features#bounded',
    spock: { mark: 'yes' },
    tlaplus: { mark: 'no', note: 'ghost vars' },
    quint: { mark: 'no' },
    warpspec: { mark: 'no' },
    everystate: { mark: 'no' },
    tlats: { mark: 'no' },
    lemmascript: { mark: 'no' },
  },
  {
    feature: 'Branching time (CTL ∖ X)',
    href: '/features#branching',
    spock: { mark: 'yes', note: 'AG EF, AF, EG' },
    tlaplus: { mark: 'no' },
    quint: { mark: 'no' },
    warpspec: { mark: 'no' },
    everystate: { mark: 'no' },
    tlats: { mark: 'no' },
    lemmascript: { mark: 'no' },
  },
  {
    feature: 'Qualitative MDP probability',
    href: '/features#probability',
    spock: { mark: 'yes', note: 'random' },
    tlaplus: { mark: 'no' },
    quint: { mark: 'no' },
    warpspec: { mark: 'no' },
    everystate: { mark: 'no' },
    tlats: { mark: 'no' },
    lemmascript: { mark: 'no' },
  },
  {
    feature: 'Unbounded proofs (any N)',
    href: '/features#proofs',
    spock: { mark: 'yes', note: 'EPR + Z3/cvc5' },
    tlaplus: { mark: 'yes', note: 'TLAPM' },
    quint: { mark: 'partial', note: 'bounded SMT' },
    warpspec: { mark: 'no' },
    everystate: { mark: 'no' },
    tlats: { mark: 'yes', note: 'TLAPM' },
    lemmascript: { mark: 'yes', note: 'Dafny / Lean' },
  },
  {
    feature: 'Trace / MBT conformance',
    href: '/features#engines',
    spock: { mark: 'yes', note: '10+ langs' },
    tlaplus: { mark: 'no', note: 'external' },
    quint: { mark: 'yes', note: 'ITF / MBT' },
    warpspec: { mark: 'no' },
    everystate: { mark: 'yes', note: 'conform' },
    tlats: { mark: 'yes', note: 'TS' },
    lemmascript: { mark: 'yes', note: 'TS code' },
  },
  {
    feature: 'Mechanized meta-theory',
    href: '/research#lean',
    spock: { mark: 'yes', note: 'Lean 4' },
    tlaplus: { mark: 'no' },
    quint: { mark: 'no' },
    warpspec: { mark: 'no' },
    everystate: { mark: 'no' },
    tlats: { mark: 'no' },
    lemmascript: { mark: 'partial', note: 'Lean target' },
  },
];

function renderCompareCell(cell: CompareCell, ours = false): string {
  const sym = cell.mark === 'yes' ? '✓' : cell.mark === 'partial' ? '◐' : '—';
  const cls = `cmp-cell cmp-${cell.mark}${ours ? ' cmp-ours' : ''}`;
  const note = cell.note ? `<span class="cmp-note">${esc(cell.note)}</span>` : '';
  return `<td class="${cls}"><span class="cmp-sym" aria-label="${cell.mark}">${sym}</span>${note}</td>`;
}

function languageMatrix(): string {
  const rows = COMPARE_ROWS.map((r) => {
    const label = r.href
      ? `<a class="cmp-feat-link" href="${r.href}">${esc(r.feature)}</a>`
      : esc(r.feature);
    return `<tr>
      <th scope="row">${label}</th>
      ${renderCompareCell(r.spock, true)}
      ${renderCompareCell(r.tlaplus)}
      ${renderCompareCell(r.quint)}
      ${renderCompareCell(r.warpspec)}
      ${renderCompareCell(r.everystate)}
      ${renderCompareCell(r.tlats)}
      ${renderCompareCell(r.lemmascript)}
    </tr>`;
  }).join('\n');

  return `<section class="band band-tinted" id="compare" aria-labelledby="compare-heading">
    <div class="container">
      <div class="band-head">
        <h2 id="compare-heading">How Spock compares</h2>
        <p>One typed specification language across temporal, branching, and probabilistic logics — with native CPU/GPU checking, inductive proofs, and live trace conformance. <a class="inline-link" href="/features">Explore all features →</a></p>
      </div>
      <div class="table-card cmp-wrap">
        <table class="cmp-table">
          <thead>
            <tr>
              <th scope="col">Capability</th>
              <th scope="col" class="cmp-ours">Spock</th>
              <th scope="col"><a class="cmp-col-link" href="/compare/tla">TLA+</a></th>
              <th scope="col"><a class="cmp-col-link" href="/compare/quint">Quint</a></th>
              <th scope="col"><a class="cmp-col-link" href="/compare/tla">warpspec</a></th>
              <th scope="col"><a class="cmp-col-link" href="/compare/tla">everystate</a></th>
              <th scope="col"><a class="cmp-col-link" href="/compare/tla">tla-ts</a></th>
              <th scope="col"><a class="cmp-col-link" href="/compare/lemmascript">LemmaScript</a></th>
            </tr>
          </thead>
          <tbody>
            ${rows}
          </tbody>
        </table>
      </div>
      <p class="cmp-deep-links">
        Deep dives:
        <a class="inline-link" href="/compare/tla">Spock vs TLA+ (TLC, warpspec, everystate, tla-ts)</a> ·
        <a class="inline-link" href="/compare/quint">Spock vs Quint</a> ·
        <a class="inline-link" href="/compare/lemmascript">Spock vs LemmaScript</a>
      </p>
    </div>
  </section>`;
}

function bughuntBand(): string {
  const c = BUGHUNT_CATALOG;
  const countLabel = bughuntHeadlineCount(c.totalBugs);
  const cards = featuredBugs()
    .map(
      (b) => `<a class="bh-card" href="/bughunt/${esc(b.id)}">
        <div class="bh-card-top">
          <span class="bh-card-repo">${esc(b.repo)}</span>
          <span class="bh-sev is-${esc(b.severity)}">${esc(b.severity.toUpperCase())}</span>
        </div>
        <h3 class="bh-card-title">${esc(b.title)}</h3>
        <div class="bh-card-meta">
          <span class="bh-card-cat">${esc(b.category)}</span>
          <span class="bh-card-link">Repro &amp; fix →</span>
        </div>
      </a>`,
    )
    .join('\n');

  const langChips = c.languages
    .slice(0, 8)
    .map((l) => `<span class="bh-chip">${esc(l.label)} <b>${l.count}</b></span>`)
    .join('');

  return `<section class="band band-tinted bh-landing" id="bughunt" aria-labelledby="bughunt-heading">
    <div class="container">
      <div class="band-head">
        <h2 id="bughunt-heading">${esc(countLabel)} real OSS bugs found &amp; fixed</h2>
        <p>Spock deterministic simulation testing catches linearizability violations, memory corruption, deadlocks, and protocol bugs across <strong>${c.totalRepos}</strong> open-source repositories — every finding backed by a zero-Spock reproducer and minimal surgical fix. <a class="inline-link" href="/bughunt">Browse all ${c.totalBugs} verified bugs →</a></p>
      </div>
      <div class="bh-chips">${langChips}</div>
      <div class="bh-card-grid">${cards}</div>
      <div class="bh-landing-foot">
        <a class="umatrix-btn umatrix-btn-primary" href="/bughunt">Explore all ${c.totalBugs} verified bugs &amp; diffs →</a>
        <span class="bh-landing-note">${c.criticalCount} critical · ${c.highCount} high · 100% clean-checkout verified</span>
      </div>
    </div>
  </section>`;
}

export function landing(): string {
  return pageShell({
    active: 'home',
    title: 'spock — a fast formal verification toolkit for agents',
    ogTitle: 'spock — formal verification for agents & your existing toolchain',
    description:
      'Spock is the formal specification and verification toolchain for agents and humans — model check on CPU or GPU, prove invariants for any N, and verify real code inside Vitest, Tear, cargo test, and Tokio Turmoil.',
    ogDescription:
      'One typed .spock spec checks your design on CPU and GPU, proves invariants for any N, and holds your implementation to the spec inside Vitest, Tear, cargo test, and Tokio Turmoil.',
    ogUrl: 'https://spock.leostera.dev/',
    wrapMain: false,
    body: `<section class="hero">
  <div class="container hero-grid">
    <div class="hero-copy">
      <h1 id="title">Spock is a <em class="hero-accent">fast</em> formal verification toolkit for agents.</h1>
      <p class="hero-lede">Modeling language, CPU/GPU model checker, prover, trace verifier, and DST adapters. All in one binary.</p>
      ${onboardBlock()}
    </div>
    <div class="hero-chart-col">
      ${heroBenchChart()}
    </div>
  </div>
</section>

${worksWithStrip()}

<main>
  ${bughuntBand()}

  <section class="band" id="loop" aria-labelledby="loop-heading">
    <div class="container">
      <div class="band-head">
        <h2 id="loop-heading">The fastest loop from idea to correct programs</h2>
        <p>Sketch the spec, catch counterexamples in milliseconds, prove invariants for any <em>N</em>, and hold real code to the same model. New to formal specs? <a class="inline-link" href="/book">The Little Checker</a> teaches spock from zero.</p>
      </div>
      ${verificationLoop()}
    </div>
  </section>

  ${languageMatrix()}
</main>`,
  });
}
