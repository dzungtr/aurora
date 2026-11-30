// Reindex control (spec #118, D11): store-wide, so it lives on the session list
// only. A status line shows how much of the store is in the Search index; the
// button starts a Reindex and is disabled while one runs, during which the
// status is polled every 2 seconds.

import { useEffect, useRef, useState } from "react";
import { previewApi, type IndexStatus } from "./previewApi";

const POLL_MS = 2000;

/**
 * `<indexed> of <total> indexed · <embedded> embedded · model <model>` when an
 * embedding endpoint is configured (`<pending> pending` appended when above
 * zero), else `<indexed> of <total> indexed · embedding off`.
 */
export function indexStatusLine(status: IndexStatus): string {
  const indexed = `${status.indexed} of ${status.total} indexed`;
  if (status.model === null) return `${indexed} · embedding off`;
  const line = `${indexed} · ${status.embedded} embedded · model ${status.model}`;
  return status.pending > 0 ? `${line} · ${status.pending} pending` : line;
}

export function ReindexControlView({
  status,
  error,
  onReindex,
}: {
  status: IndexStatus | null;
  error: string | null;
  onReindex: () => void;
}) {
  const problem = error ?? status?.last_error ?? null;
  return (
    <div className="aur-reindex">
      {status && <span className="aur-reindex__line">{indexStatusLine(status)}</span>}
      <button
        className="aur-reindex__btn"
        disabled={status?.state === "running"}
        onClick={onReindex}
        title="Index artifacts missing from the search index and drop entries for deleted ones"
      >
        Reindex
      </button>
      {problem && <span className="aur-preview__error">{problem}</span>}
    </div>
  );
}

export function ReindexControl() {
  const [status, setStatus] = useState<IndexStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);

  const apply = (next: IndexStatus) => {
    if (!alive.current) return;
    setError(null);
    setStatus(next);
  };
  const fail = (e: unknown) => {
    if (alive.current) setError(e instanceof Error ? e.message : String(e));
  };

  useEffect(() => {
    alive.current = true;
    previewApi.getIndexStatus().then(apply).catch(fail);
    return () => {
      alive.current = false;
    };
  }, []);

  const running = status?.state === "running";
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => previewApi.getIndexStatus().then(apply).catch(fail), POLL_MS);
    return () => clearInterval(timer);
  }, [running]);

  return <ReindexControlView status={status} error={error} onReindex={() => previewApi.reindex().then(apply).catch(fail)} />;
}
