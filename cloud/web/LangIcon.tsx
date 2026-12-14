interface LangMeta {
  id: string;
  label: string;
}

export function detectLanguage(raw?: string | null): LangMeta | null {
  if (!raw) return null;
  const v = raw.trim().toLowerCase();
  if (!v) return null;
  if (v === "python" || v === "py" || v === "cpython" || v === "pytest" || v.endsWith(".py")) {
    return { id: "python", label: "Python" };
  }
  if (v === "rust" || v === "rs" || v === "cargo" || v.endsWith(".rs")) {
    return { id: "rust", label: "Rust" };
  }
  if (v === "go" || v === "golang" || v.endsWith(".go")) {
    return { id: "go", label: "Go" };
  }
  if (v === "ruby" || v === "rb" || v === "cruby" || v.endsWith(".rb")) {
    return { id: "ruby", label: "Ruby" };
  }
  if (
    v === "js" ||
    v === "javascript" ||
    v === "node" ||
    v === "nodejs" ||
    v === "starlingmonkey" ||
    v === "quickjs" ||
    v.endsWith(".js") ||
    v.endsWith(".mjs")
  ) {
    return { id: "js", label: "JavaScript" };
  }
  if (v === "ts" || v === "typescript" || v.endsWith(".ts") || v.endsWith(".tsx")) {
    return { id: "ts", label: "TypeScript" };
  }
  if (v === "erlang" || v === "erl" || v === "beam" || v === "atomvm" || v.endsWith(".erl")) {
    return { id: "erlang", label: "Erlang / AtomVM" };
  }
  if (v === "elixir" || v === "ex" || v.endsWith(".ex")) {
    return { id: "elixir", label: "Elixir" };
  }
  if (v === "wasm" || v === "wasi" || v === "webassembly" || v.endsWith(".wasm")) {
    return { id: "wasm", label: "WebAssembly" };
  }
  if (v === "c" || v === "cpp" || v === "c++" || v.endsWith(".c") || v.endsWith(".cpp")) {
    return { id: "c", label: v.includes("++") || v.includes("pp") ? "C++" : "C" };
  }
  if (v === "zig" || v.endsWith(".zig")) {
    return { id: "zig", label: "Zig" };
  }
  if (v === "spock" || v.endsWith(".spock")) {
    return { id: "spock", label: "Spock" };
  }
  return null;
}

export function LangIcon({
  value,
  size = 14,
  className = "",
}: {
  value?: string | null;
  size?: number;
  className?: string;
}) {
  const meta = detectLanguage(value);
  if (!meta) {
    if (!value) return null;
    return (
      <span className={`font-mono text-[10px] text-[var(--spock-ink-3)] ${className}`}>
        {value}
      </span>
    );
  }

  const wrapClass = `inline-flex items-center justify-center shrink-0 ${className}`;

  switch (meta.id) {
    case "python":
      return (
        <span className={wrapClass} title={meta.label} aria-label={meta.label}>
          <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
              d="M11.914 2C6.968 2 7.277 4.142 7.277 4.142l.005 2.22h4.718v.666H5.41S2 6.64 2 12.01c0 5.37 2.978 5.18 2.978 5.18h1.778v-2.492s-.096-2.978 2.93-2.978h5.044s2.834.046 2.834-2.738V4.682S17.994 2 11.914 2Zm-2.8 1.547a.912.912 0 1 1 0 1.825.912.912 0 0 1 0-1.825Z"
              fill="#3776AB"
            />
            <path
              d="M12.086 22c4.946 0 4.637-2.142 4.637-2.142l-.005-2.22H12v-.666h6.59S22 17.36 22 11.99c0-5.37-2.978-5.18-2.978-5.18h-1.778v2.492s.096 2.978-2.93 2.978H9.27s-2.834-.046-2.834 2.738v4.3S6.006 22 12.086 22Zm2.8-1.547a.912.912 0 1 1 0-1.825.912.912 0 0 1 0 1.825Z"
              fill="#FFD43B"
            />
          </svg>
        </span>
      );

    case "rust":
      return (
        <span className={wrapClass} title={meta.label} aria-label={meta.label}>
          <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <circle cx="12" cy="12" r="9" stroke="#CE422B" strokeWidth="2.1" strokeDasharray="3.2 1.8" />
            <circle cx="12" cy="12" r="6.8" stroke="#CE422B" strokeWidth="1.2" />
            <path
              d="M8.6 15.6V8.6h4.2c1.45 0 2.4.85 2.4 2.05 0 .95-.55 1.65-1.45 1.9l1.65 3.05h-1.85l-1.45-2.75H10.3v2.75H8.6Zm1.7-4.15h2.25c.6 0 .98-.32.98-.82 0-.52-.38-.82-.98-.82H10.3v1.64Z"
              fill="currentColor"
            />
          </svg>
        </span>
      );

    case "go":
      return (
        <span className={wrapClass} title={meta.label} aria-label={meta.label}>
          <svg width={size + 2} height={size} viewBox="0 0 28 24" fill="none" aria-hidden="true">
            <rect x="1" y="4" width="26" height="16" rx="4" fill="#00ADD8" />
            <path
              d="M12.2 12.6H9.8v1.3h1.2c-.25.7-.9 1.15-1.8 1.15-1.25 0-2.1-.92-2.1-2.25s.88-2.25 2.15-2.25c.82 0 1.44.36 1.78 1l1.3-.75C11.75 9.6 10.65 9 9.25 9 7.05 9 5.5 10.55 5.5 12.8c0 2.24 1.52 3.78 3.65 3.78 2.1 0 3.4-1.42 3.4-3.48v-.5h-.35Zm6.1-3.6c-2.22 0-3.75 1.54-3.75 3.8s1.53 3.78 3.75 3.78 3.75-1.52 3.75-3.78S20.52 9 18.3 9Zm0 6.12c-1.25 0-2.12-.95-2.12-2.32 0-1.38.87-2.34 2.12-2.34s2.12.96 2.12 2.34c0 1.37-.87 2.32-2.12 2.32Z"
              fill="#ffffff"
            />
          </svg>
        </span>
      );

    case "ruby":
      return (
        <span className={wrapClass} title={meta.label} aria-label={meta.label}>
          <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M6.5 4h11L21 9.5 12 20 3 9.5 6.5 4Z" fill="#CC342D" />
            <path d="M6.5 4h11L15 9.5H9L6.5 4Z" fill="#E9574F" />
            <path d="M9 9.5h6L12 20 9 9.5Z" fill="#A61E18" />
          </svg>
        </span>
      );

    case "js":
      return (
        <span className={wrapClass} title={meta.label} aria-label={meta.label}>
          <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <rect x="2" y="2" width="20" height="20" rx="3" fill="#F7DF1E" />
            <path
              d="M11.6 17.3c0 1.5-.88 2.2-2.18 2.2-1.15 0-1.82-.6-2.17-1.32l1.18-.72c.22.4.43.75.93.75.47 0 .77-.19.77-.92v-5h1.47v5.01Zm4.65 2.2c-1.42 0-2.34-.68-2.79-1.56l1.18-.69c.31.51.72.89 1.44.89.6 0 .99-.3.99-.72 0-.5-.4-.68-1.06-.97l-.36-.16c-1.05-.45-1.75-1.01-1.75-2.2 0-1.1.84-1.93 2.15-1.93.93 0 1.6.32 2.08 1.17l-1.14.73c-.25-.45-.52-.63-.94-.63-.43 0-.7.27-.7.63 0 .44.27.62.9.89l.36.15c1.24.53 1.94 1.07 1.94 2.29 0 1.31-1.03 2.11-2.3 2.11Z"
              fill="#111315"
            />
          </svg>
        </span>
      );

    case "ts":
      return (
        <span className={wrapClass} title={meta.label} aria-label={meta.label}>
          <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <rect x="2" y="2" width="20" height="20" rx="3" fill="#3178C6" />
            <path
              d="M11.2 13.5H9.1v5.8H7.5v-5.8H5.4v-1.3h5.8v1.3Zm5.2 5.95c-1.4 0-2.3-.64-2.74-1.5l1.18-.7c.31.52.73.88 1.45.88.62 0 1.02-.3 1.02-.72 0-.5-.4-.68-1.08-.97l-.36-.15c-1.05-.45-1.75-1.01-1.75-2.18 0-1.1.84-1.93 2.14-1.93.93 0 1.6.32 2.08 1.17l-1.14.73c-.25-.45-.52-.63-.94-.63-.43 0-.7.27-.7.63 0 .44.27.62.9.89l.36.15c1.23.53 1.93 1.07 1.93 2.27 0 1.3-1.02 2.06-2.35 2.06Z"
              fill="#ffffff"
            />
          </svg>
        </span>
      );

    case "erlang":
      return (
        <span className={wrapClass} title={meta.label} aria-label={meta.label}>
          <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <rect x="2" y="3" width="20" height="18" rx="3" fill="#A90533" />
            <path
              d="M9.8 12.6h6.4c.05-2.6-1.4-4.5-4.1-4.5-2.75 0-4.65 2-4.65 4.85 0 2.9 1.85 4.9 4.8 4.9 1.75 0 3.05-.68 3.85-1.82l-1.3-.9c-.55.72-1.35 1.15-2.45 1.15-1.5 0-2.5-.92-2.55-2.68Zm0-1.45c.15-1.35 1.05-2.2 2.3-2.2 1.25 0 2.05.85 2.15 2.2H9.8Z"
              fill="#ffffff"
            />
          </svg>
        </span>
      );

    case "elixir":
      return (
        <span className={wrapClass} title={meta.label} aria-label={meta.label}>
          <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
              d="M12.4 2.5C9 6.6 6 10.6 6 14.5a6 6 0 0 0 12 0c0-3.4-2.3-7.4-5.6-12Z"
              fill="#6E4A7E"
            />
            <path
              d="M12.4 2.5C10.5 7 9.5 11 10.5 15c.6 2.3 2.5 4.1 4.8 4.5a5.9 5.9 0 0 0 2.7-5c0-3.4-2.3-7.4-5.6-12Z"
              fill="#9B6BB0"
              fillOpacity="0.65"
            />
          </svg>
        </span>
      );

    case "wasm":
      return (
        <span className={wrapClass} title={meta.label} aria-label={meta.label}>
          <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
              d="M14.7 2H20a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h5.3a2.7 2.7 0 0 0 5.4 0Z"
              fill="#654FF0"
            />
            <path
              d="M6.4 11.8h1.35l.85 4.4 1-4.4h1.2l1 4.4.85-4.4H14l-1.55 6.4h-1.3l-.95-4.2-.95 4.2h-1.3l-1.55-6.4Zm9.65 0h1.35l1.6 6.4h-1.35l-.3-1.35h-1.6l-.3 1.35H14.1l1.95-6.4Zm.95 3.9-.45-2.05-.45 2.05h.9Z"
              fill="#ffffff"
            />
          </svg>
        </span>
      );

    case "c":
      return (
        <span className={wrapClass} title={meta.label} aria-label={meta.label}>
          <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M12 2 20.66 7v10L12 22 3.34 17V7L12 2Z" fill="#00599C" />
            <path
              d="M14.7 14.3a3.6 3.6 0 1 1 0-4.6l1.7-1a5.5 5.5 0 1 0 0 6.6l-1.7-1Z"
              fill="#ffffff"
            />
          </svg>
        </span>
      );

    case "zig":
      return (
        <span className={wrapClass} title={meta.label} aria-label={meta.label}>
          <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <rect x="2" y="2" width="20" height="20" rx="4" fill="#F7A41D" />
            <path
              d="M6.2 7.4h11.6l-6.6 6.8h6.6v2.4H6.2l6.6-6.8H6.2V7.4Z"
              fill="#111111"
            />
          </svg>
        </span>
      );

    case "spock":
      return (
        <span className={wrapClass} title={meta.label} aria-label={meta.label}>
          <img
            src="/spock.svg"
            width={size}
            height={size}
            alt={meta.label}
            className="block shrink-0"
          />
        </span>
      );

    default:
      return null;
  }
}
