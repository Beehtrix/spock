import { CheckIcon, CopyIcon } from "@phosphor-icons/react";
import { type ReactNode, useState } from "react";
import { LangIcon } from "./LangIcon.tsx";
import { tokenClass, tokenizeLine } from "./syntax.ts";

function CodeFence({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const lines = code.replace(/\n$/, "").split("\n");

  const copy = () => {
    void navigator.clipboard.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="my-3 rounded-md border border-[var(--spock-hair)] bg-[var(--spock-code-bg)] overflow-hidden">
      <div className="h-7 px-2.5 border-b border-[var(--spock-hair)] bg-[var(--spock-paper)] flex items-center justify-between gap-2 text-[11px] font-mono text-[var(--spock-ink-3)]">
        <span className="inline-flex items-center gap-1.5">
          {lang ? <LangIcon value={lang} size={13} /> : null}
          <span>{lang || "code"}</span>
        </span>
        <button
          type="button"
          onClick={copy}
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-[var(--spock-sidebar-hover)] text-[var(--spock-ink-2)] transition-colors"
        >
          {copied ? <CheckIcon size={12} className="text-emerald-600" /> : <CopyIcon size={12} />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre className="spock-paint p-3 text-[12px] font-mono leading-[1.55] overflow-x-auto m-0">
        {lines.map((line, i) => (
          <div key={i} className="min-h-[1.55em]">
            {tokenizeLine(line, lang).map((tok, j) => {
              const cls = tokenClass(tok.kind);
              return cls ? (
                <span key={j} className={cls}>
                  {tok.text}
                </span>
              ) : (
                tok.text
              );
            })}
          </div>
        ))}
      </pre>
    </div>
  );
}

function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  // Matches: `code`, **bold**, *italic*, ~~strike~~, [label](url)
  const re = /(`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|~~[^~]+~~|\*[^*\n]+\*|\[[^\]]+\]\((https?:\/\/[^\s)]+)\))/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = re.exec(text)) !== null) {
    if (match.index > last) {
      nodes.push(text.slice(last, match.index));
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code
          key={key++}
          className="px-1.5 py-[1px] rounded bg-[var(--spock-paper)] border border-[var(--spock-hair)] font-mono text-[0.88em] text-[var(--spock-ink)]"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (
      (token.startsWith("**") && token.endsWith("**")) ||
      (token.startsWith("__") && token.endsWith("__"))
    ) {
      nodes.push(
        <strong key={key++} className="font-semibold text-[var(--spock-ink)]">
          {renderInline(token.slice(2, -2))}
        </strong>,
      );
    } else if (token.startsWith("~~") && token.endsWith("~~")) {
      nodes.push(
        <del key={key++} className="text-[var(--spock-ink-3)]">
          {renderInline(token.slice(2, -2))}
        </del>,
      );
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(<em key={key++}>{renderInline(token.slice(1, -1))}</em>);
    } else if (token.startsWith("[")) {
      const sep = token.indexOf("](");
      const label = token.slice(1, sep);
      const url = token.slice(sep + 2, -1);
      nodes.push(
        <a
          key={key++}
          href={url}
          target="_blank"
          rel="noreferrer"
          className="text-[var(--spock-teal)] underline underline-offset-2 hover:opacity-80"
        >
          {label}
        </a>,
      );
    }
    last = match.index + token.length;
  }

  if (last < text.length) {
    nodes.push(text.slice(last));
  }
  return nodes;
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((c) => c.trim());
}

export function MarkdownView({
  content,
  defaultCodeLang = "",
}: {
  content: string;
  defaultCodeLang?: string;
}) {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let k = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block
    const fence = line.match(/^\s*```([A-Za-z0-9_+-]*)\s*$/);
    if (fence) {
      const lang = fence[1] || defaultCodeLang;
      const buf: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        buf.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(<CodeFence key={k++} lang={lang} code={buf.join("\n")} />);
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      blocks.push(<hr key={k++} className="my-4 border-t border-[var(--spock-hair)]" />);
      i++;
      continue;
    }

    // Heading
    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      const text = heading[2].trim();
      const cls =
        level === 1
          ? "font-display text-lg font-bold tracking-tight text-[var(--spock-ink)] mt-4 mb-2 first:mt-0 pb-1.5 border-b border-[var(--spock-hair)]"
          : level === 2
            ? "font-display text-[15px] font-bold tracking-tight text-[var(--spock-ink)] mt-4 mb-1.5 first:mt-0"
            : level === 3
              ? "font-display text-sm font-semibold text-[var(--spock-ink)] mt-3.5 mb-1 first:mt-0"
              : "text-xs font-semibold uppercase tracking-wide text-[var(--spock-ink-2)] mt-3 mb-1";
      blocks.push(
        <div key={k++} className={cls}>
          {renderInline(text)}
        </div>,
      );
      i++;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      blocks.push(
        <blockquote
          key={k++}
          className="my-2.5 pl-3 border-l-2 border-[var(--spock-teal)] text-[13px] text-[var(--spock-ink-2)] space-y-1"
        >
          {quoteLines.map((ql, idx) => (
            <p key={idx} className="m-0 leading-relaxed">
              {renderInline(ql)}
            </p>
          ))}
        </blockquote>,
      );
      continue;
    }

    // GitHub-flavored table
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const header = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      blocks.push(
        <div key={k++} className="my-3 overflow-x-auto rounded-md border border-[var(--spock-hair)]">
          <table className="w-full text-left text-xs border-collapse">
            <thead className="bg-[var(--spock-paper)] border-b border-[var(--spock-hair)]">
              <tr>
                {header.map((h, hi) => (
                  <th key={hi} className="px-3 py-1.5 font-semibold text-[var(--spock-ink)]">
                    {renderInline(h)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--spock-hair)]">
              {rows.map((r, ri) => (
                <tr key={ri}>
                  {r.map((cell, ci) => (
                    <td key={ci} className="px-3 py-1.5 text-[var(--spock-ink-2)]">
                      {renderInline(cell)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ""));
        i++;
      }
      blocks.push(
        <ul key={k++} className="my-2 pl-5 list-disc space-y-1 text-[13px] text-[var(--spock-ink)] leading-relaxed">
          {items.map((item, idx) => (
            <li key={idx}>{renderInline(item)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
        i++;
      }
      blocks.push(
        <ol key={k++} className="my-2 pl-5 list-decimal space-y-1 text-[13px] text-[var(--spock-ink)] leading-relaxed">
          {items.map((item, idx) => (
            <li key={idx}>{renderInline(item)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // Paragraph (join consecutive non-special lines)
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*```/.test(lines[i]) &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*([-*_])\1{2,}\s*$/.test(lines[i])
    ) {
      para.push(lines[i]);
      i++;
    }
    blocks.push(
      <p key={k++} className="my-2 text-[13px] text-[var(--spock-ink)] leading-[1.65] first:mt-0">
        {renderInline(para.join(" "))}
      </p>,
    );
  }

  return <div className="max-w-4xl">{blocks}</div>;
}
