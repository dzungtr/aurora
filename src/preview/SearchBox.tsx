// Search box for the shared top bar. The page fixes the scope (all sessions,
// or one session); the viewer never chooses it and the query never reaches the
// URL. Selecting a hit navigates in-app, since a full page load would reset
// module-level follow state (#108).

import { useEffect, useRef, useState, type MouseEvent } from "react";
import { Icon } from "../components/Icon";
import { useTheme } from "../lib/themeStore";
import { previewApi, previewUrl, navigate, type SearchResponse } from "./previewApi";
import { typeMeta } from "./typeMeta";

export type SearchScope = { kind: "all" } | { kind: "session"; id: string; title: string };

export const SEARCH_DEBOUNCE_MS = 250;
export const SEARCH_MIN_CHARS = 2;

type Result = { query: string; response: SearchResponse } | { query: string; error: string };

export function SearchBox({ scope }: { scope: SearchScope }) {
  const theme = useTheme();
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<Result | null>(null);
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  const sessionId = scope.kind === "session" ? scope.id : undefined;
  const q = query.trim();

  useEffect(() => {
    const mine = ++seq.current;
    if (q.length < SEARCH_MIN_CHARS) {
      setResult(null);
      return;
    }
    const timer = setTimeout(() => {
      previewApi
        .search(q, sessionId)
        .then((response) => mine === seq.current && setResult({ query: q, response }))
        .catch((e) => mine === seq.current && setResult({ query: q, error: e instanceof Error ? e.message : String(e) }));
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [q, sessionId]);

  useEffect(() => {
    const onDown = (e: Event) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);

  const select = (e: MouseEvent<HTMLAnchorElement>) => {
    // Let the browser handle new-tab / modified clicks.
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(e.currentTarget.getAttribute("href")!);
    setOpen(false);
    setQuery("");
  };

  const showDrop = open && result !== null && q.length >= SEARCH_MIN_CHARS;
  const response = result && "response" in result ? result.response : null;

  return (
    <div className="aur-search__wrap" ref={wrap}>
      <div className="aur-search">
        <Icon name="uil:search" size={15} />
        <input
          type="search"
          aria-label={scope.kind === "all" ? "Search all sessions" : `Search in ${scope.title}`}
          placeholder={scope.kind === "all" ? "Search all sessions" : `Search in ${scope.title}`}
          value={query}
          onChange={(e) => { setQuery(e.target.value); setOpen(true); }}
          onFocus={() => setOpen(true)}
          onKeyDown={(e) => { if (e.key === "Escape") setOpen(false); }}
        />
      </div>

      {showDrop && (
        <div className="aur-search__drop" role="listbox">
          {result && "error" in result && <div className="aur-search__note aur-search__note--error">{result.error}</div>}
          {response && response.hits.length === 0 && <div className="aur-search__note">No results</div>}
          {response?.hits.map((h) => {
            const t = typeMeta(h.type, theme);
            return (
              <a
                key={`${h.session_id}/${h.artifact_id}`}
                className="aur-search__hit"
                href={previewUrl(h.session_id, h.artifact_id)}
                onClick={select}
              >
                <div className="aur-search__hitrow">
                  <span className="aur-search__type" style={{ background: t.color + "22", color: t.color }}>
                    <Icon name={t.icon} size={12} /> {t.label}
                  </span>
                  <span className="aur-search__title">{h.title}</span>
                  {scope.kind === "all" && <span className="aur-search__session">{h.session_title}</span>}
                </div>
                {h.snippet && <div className="aur-search__snippet">{h.snippet}</div>}
              </a>
            );
          })}
          {response?.mode === "keyword" && <div className="aur-search__foot">keyword only</div>}
        </div>
      )}
    </div>
  );
}
