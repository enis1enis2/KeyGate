import React, { useState, useEffect } from 'react';
import { RefreshCw, ScrollText, ShieldAlert, CheckCircle2 } from 'lucide-react';
import type { AdminAuditEntry } from '../types';
import { fetchAuditLog, errorMessage } from '../api';

const LIMIT = 200;

// DECISION: The audit trail is read-only by design — there is no delete button, because an audit
// log an admin can prune from the console is not an audit log. It also never shows request bodies:
// the backend does not store them (they carry upstream API keys).
export const AuditTrailTab: React.FC = () => {
  const [entries, setEntries] = useState<AdminAuditEntry[]>([]);
  const [actorFilter, setActorFilter] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetchAuditLog({ actor: actorFilter || undefined, limit: LIMIT, signal: controller.signal })
      .then((rows) => {
        if (controller.signal.aborted) return;
        setEntries(rows);
        setError(null);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(errorMessage(err));
      });
    return () => controller.abort();
  }, [actorFilter]);

  const handleRefresh = () => {
    setIsLoading(true);
    void fetchAuditLog({ actor: actorFilter || undefined, limit: LIMIT })
      .then((rows) => {
        setEntries(rows);
        setError(null);
      })
      .catch((err) => setError(errorMessage(err)))
      .finally(() => setIsLoading(false));
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 border-b border-slate-800 pb-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-white">Admin Audit Trail</h1>
          <p className="text-sm text-slate-400">
            Every mutating management request — who made it, which path, and what the gateway answered.
            Reads are not recorded and request bodies are never stored.
          </p>
        </div>

        <button
          type="button"
          onClick={handleRefresh}
          disabled={isLoading}
          className="flex items-center gap-1.5 self-start rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-200 transition-colors hover:bg-slate-700"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${isLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
          Refresh
        </button>
      </div>

      {error && (
        <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
          {error}
        </p>
      )}

      <div className="flex flex-wrap items-end gap-4 rounded-xl border border-slate-800/80 bg-slate-900/60 p-4 font-mono text-xs">
        <div className="min-w-[200px] flex-1">
          <label htmlFor="audit-actor-filter" className="mb-1 block text-[10px] uppercase text-slate-400">
            Filter by actor
          </label>
          <input
            id="audit-actor-filter"
            type="text"
            value={actorFilter}
            onChange={(event) => setActorFilter(event.target.value)}
            placeholder="e.g. owner"
            className="w-full rounded border border-slate-800 bg-slate-950 px-2.5 py-1.5 text-slate-200"
          />
        </div>
        <p className="text-[10px] uppercase tracking-wider text-slate-500">
          {entries.length} entr{entries.length === 1 ? 'y' : 'ies'} shown
        </p>
      </div>

      <div className="overflow-hidden rounded-xl border border-slate-800/80 bg-slate-900/60">
        {entries.length === 0 ? (
          <div className="flex flex-col items-center gap-2 p-10 text-center text-xs font-mono text-slate-400">
            <ScrollText className="h-5 w-5 text-slate-600" aria-hidden="true" />
            No admin mutations recorded yet. Saving a provider, key, pool or gateway key will appear here.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs font-mono">
              <thead>
                <tr className="border-b border-slate-800 bg-slate-950/60 text-[11px] uppercase tracking-wider text-slate-400">
                  <th className="px-4 py-3">Time</th>
                  <th className="px-4 py-3">Actor</th>
                  <th className="px-4 py-3">Method</th>
                  <th className="px-4 py-3">Path</th>
                  <th className="px-4 py-3">Result</th>
                  <th className="px-4 py-3">Client</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {entries.map((entry) => {
                  const denied = entry.status_code >= 400;
                  return (
                    <tr key={entry.id} className="transition-colors hover:bg-slate-800/30">
                      <td className="whitespace-nowrap px-4 py-3 text-slate-400">
                        {new Date(entry.created_at).toLocaleString()}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3">
                        <span
                          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                            entry.actor === 'unauthenticated'
                              ? 'border-amber-500/20 bg-amber-500/10 text-amber-300'
                              : 'border-indigo-500/20 bg-indigo-500/10 text-indigo-300'
                          }`}
                        >
                          {entry.actor}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-slate-300">{entry.method}</td>
                      <td className="px-4 py-3 text-white">{entry.path}</td>
                      <td className="whitespace-nowrap px-4 py-3">
                        {denied ? (
                          <span className="inline-flex items-center gap-1 rounded-full border border-rose-500/20 bg-rose-500/10 px-2 py-0.5 text-[10px] font-semibold text-rose-400">
                            <ShieldAlert className="h-3 w-3" aria-hidden="true" />
                            {entry.status_code}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/20 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-semibold text-emerald-400">
                            <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                            {entry.status_code}
                          </span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-slate-500">{entry.client_ip ?? '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
