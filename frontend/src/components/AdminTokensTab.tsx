import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import type { AdminToken } from '../types';
import {
  LifecycleDisabledError,
  createAdminToken,
  errorMessage,
  fetchAdminTokens,
  revokeAdminToken,
  rotateAdminToken,
  rotateOwnAdminToken,
  setAdminToken,
} from '../api';
import { expiringSoon, expiryInfo } from '../tokenExpiry';
import { Modal } from './Modal';
import { ConfirmDialog } from './ConfirmDialog';

type PendingAction =
  | { kind: 'rotate'; token: AdminToken }
  | { kind: 'revoke'; token: AdminToken }
  | { kind: 'self' }
  | null;

export const AdminTokensTab: React.FC = () => {
  const [tokens, setTokens] = useState<AdminToken[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [disabledReason, setDisabledReason] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [actor, setActor] = useState('');
  const [ttlDays, setTtlDays] = useState('30');
  const [revealed, setRevealed] = useState<{ label: string; token: string } | null>(null);
  const [pending, setPending] = useState<PendingAction>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const rows = await fetchAdminTokens({ signal });
      if (signal?.aborted) return;
      setTokens(rows);
      setDisabledReason(null);
      setErrorMsg(null);
    } catch (err) {
      if (signal?.aborted) return;
      if (err instanceof LifecycleDisabledError) {
        setTokens([]);
        setDisabledReason(err.message);
      } else {
        setErrorMsg(errorMessage(err));
      }
    } finally {
      if (!signal?.aborted) setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    fetchAdminTokens({ signal: controller.signal })
      .then((rows) => {
        if (controller.signal.aborted) return;
        setTokens(rows);
        setDisabledReason(null);
        setErrorMsg(null);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        if (err instanceof LifecycleDisabledError) {
          setTokens([]);
          setDisabledReason(err.message);
        } else {
          setErrorMsg(errorMessage(err));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setIsLoading(false);
      });
    return () => controller.abort();
  }, []);

  const copyToken = (value: string) => {
    void navigator.clipboard.writeText(value);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!actor.trim()) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await createAdminToken({
        actor: actor.trim().toLowerCase(),
        expires_in_days: Math.max(0, parseInt(ttlDays, 10) || 0),
      });
      setRevealed({ label: res.actor, token: res.token });
      setShowCreate(false);
      setActor('');
      await load();
    } catch (err) {
      setErrorMsg(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmed = async () => {
    if (!pending) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      if (pending.kind === 'self') {
        const res = await rotateOwnAdminToken();
        // Keep this console signed in with the replacement instead of forcing a re-login.
        setAdminToken(res.token);
        setRevealed({ label: `${res.actor} (this console)`, token: res.token });
      } else if (pending.kind === 'rotate') {
        const res = await rotateAdminToken(pending.token.id);
        setRevealed({ label: pending.token.actor, token: res.token });
      } else {
        await revokeAdminToken(pending.token.id);
      }
      setPending(null);
      await load();
    } catch (err) {
      setErrorMsg(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const expiringTokens = expiringSoon(tokens);

  if (disabledReason) {
    return (
      <div className="space-y-6">
        <Header onRotateSelf={undefined} />
        <div className="bg-slate-900/60 rounded-xl border border-slate-800/80 p-6 space-y-4">
          <div className="flex items-center gap-2 text-amber-300">
            <ShieldAlert className="w-5 h-5" />
            <h2 className="text-sm font-bold uppercase tracking-wider">Token lifecycle is off</h2>
          </div>
          <p className="text-xs text-slate-300 max-w-2xl">
            Admin token rotation, expiry and revocation are opt-in. Gateway keys still work exactly
            as before, and the gateway keeps authenticating with <span className="font-mono">KEYGATE_ADMIN_TOKEN</span>.
          </p>
          <div className="bg-slate-950 border border-slate-800 rounded-lg p-3 font-mono text-[11px] text-slate-300 space-y-1">
            <div>KEYGATE_TOKEN_LIFECYCLE_ENABLED=true</div>
            <div>KEYGATE_TOKEN_TTL_DAYS=30</div>
          </div>
          <ol className="list-decimal list-inside text-xs text-slate-300 space-y-1">
            <li>Set the variables in the gateway environment (or <span className="font-mono">.env</span>).</li>
            <li>Restart the gateway once; env admin identities are seeded into SQLite on first use.</li>
            <li>Keep the env token until you have rotated a replacement and confirmed it works.</li>
          </ol>
          <p className="text-[11px] text-slate-400">
            The full enablement, recovery and rollback guide is in{' '}
            <span className="font-mono text-slate-300">docs/token-lifecycle.md</span>.
          </p>
          <p className="text-[11px] text-rose-300">{disabledReason}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <Header
        onRotateSelf={() => setPending({ kind: 'self' })}
        onRefresh={() => { void load(); }}
        onCreate={() => setShowCreate(true)}
      />

      {errorMsg && (
        <div role="alert" className="text-xs text-rose-400 bg-rose-950/20 border border-rose-900/40 p-2.5 rounded-lg flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 flex-shrink-0" />
          {errorMsg}
        </div>
      )}

      {expiringTokens.length > 0 && (
        <div role="status" className="flex items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-200">
          <AlertTriangle className="w-4 h-4 flex-shrink-0" />
          {expiringTokens.length === 1
            ? '1 active admin token expires within 7 days.'
            : `${expiringTokens.length} active admin tokens expire within 7 days.`}{' '}
          Rotate them before they lock out automation.
        </div>
      )}

      <div className="bg-slate-900/60 rounded-xl border border-slate-800/80 overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-800 flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-indigo-400" />
          <h2 className="text-sm font-bold text-white uppercase tracking-wider">Database-backed admin tokens</h2>
        </div>

        {isLoading ? (
          <div className="px-6 py-8 text-xs text-slate-400">Loading admin tokens…</div>
        ) : tokens.length === 0 ? (
          <div className="px-6 py-8 text-xs text-slate-400">
            No admin tokens yet. Env identities are seeded on the first authenticated request.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs font-mono">
              <thead>
                <tr className="bg-slate-950/60 text-slate-400 border-b border-slate-800 uppercase tracking-wider text-[11px]">
                  <th className="py-3 px-4">Actor</th>
                  <th className="py-3 px-4">Masked Token</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4">Expires</th>
                  <th className="py-3 px-4">Created</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {tokens.map((token) => (
                  <tr key={token.id} className="hover:bg-slate-800/30 transition-colors">
                    <td className="py-3 px-4 font-sans font-semibold text-white">{token.actor}</td>
                    <td className="py-3 px-4 text-slate-300">{token.masked_token}</td>
                    <td className="py-3 px-4">
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                          token.is_active
                            ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20'
                            : 'bg-rose-500/10 text-rose-400 border border-rose-500/20'
                        }`}
                      >
                        {token.is_active ? 'Active' : 'Revoked'}
                      </span>
                    </td>
                    <td className="py-3 px-4">
                      <span
                        className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-semibold ${expiryInfo(token.expires_at).className}`}
                      >
                        {expiryInfo(token.expires_at).label}
                      </span>
                    </td>
                    <td className="py-3 px-4 text-slate-400">
                      {new Date(token.created_at).toLocaleDateString()}
                    </td>
                    <td className="py-3 px-4 text-right">
                      {token.is_active && (
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setPending({ kind: 'rotate', token })}
                            className="min-h-6 px-2.5 py-1 rounded bg-slate-800 hover:bg-indigo-900/40 text-slate-300 hover:text-indigo-300 text-xs transition-colors inline-flex items-center gap-1"
                          >
                            <RefreshCw className="w-3 h-3" />
                            Rotate
                          </button>
                          <button
                            type="button"
                            onClick={() => setPending({ kind: 'revoke', token })}
                            className="min-h-6 px-2.5 py-1 rounded bg-slate-800 hover:bg-rose-900/40 text-slate-300 hover:text-rose-400 text-xs transition-colors inline-flex items-center gap-1"
                          >
                            <Trash2 className="w-3 h-3" />
                            Revoke
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <Modal open={showCreate} onClose={() => setShowCreate(false)} title="Issue admin token" widthClassName="max-w-md">
        <form onSubmit={handleCreate} className="space-y-4">
          <div>
            <label htmlFor="admin-token-actor" className="block text-xs font-semibold text-slate-300 mb-1">
              Actor name
            </label>
            <input
              id="admin-token-actor"
              type="text"
              value={actor}
              onChange={(event) => setActor(event.target.value)}
              placeholder="e.g. ha-integration"
              required
              className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-white focus:border-indigo-500 focus:outline-none"
            />
            <span className="text-[10px] text-slate-400 block mt-1">
              Lowercase letters, digits, dots, dashes or underscores. The actor appears in the audit trail.
            </span>
          </div>
          <div>
            <label htmlFor="admin-token-ttl" className="block text-xs font-semibold text-slate-300 mb-1">
              Expires in (days)
            </label>
            <input
              id="admin-token-ttl"
              type="number"
              min={0}
              value={ttlDays}
              onChange={(event) => setTtlDays(event.target.value)}
              className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-white"
            />
            <span className="text-[10px] text-slate-400 block mt-1">0 removes the expiry.</span>
          </div>
          <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
            <button
              type="button"
              onClick={() => setShowCreate(false)}
              className="min-h-8 px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold rounded-lg"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy}
              className="min-h-8 px-4 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-semibold rounded-lg"
            >
              {busy ? 'Issuing…' : 'Issue token'}
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={revealed !== null}
        onClose={() => setRevealed(null)}
        title="Save this admin token now"
        widthClassName="max-w-lg"
      >
        <div className="flex items-center gap-2 text-emerald-400">
          <ShieldCheck className="w-5 h-5" />
          <span className="text-xs font-semibold">{revealed?.label}</span>
        </div>
        <p className="text-xs text-slate-300">
          This is the only time the new secret is shown. The previous token for this identity stops
          working immediately; update the client or Home Assistant integration now.
        </p>
        <div className="bg-slate-950 p-3 rounded-lg border border-slate-800 flex items-center justify-between gap-3 font-mono text-xs text-emerald-400 break-all">
          <span>{revealed?.token}</span>
          <button
            type="button"
            onClick={() => revealed && copyToken(revealed.token)}
            aria-label="Copy admin token"
            className="min-h-8 min-w-8 p-1.5 rounded bg-slate-800 hover:bg-slate-700 text-white flex-shrink-0 inline-flex items-center justify-center"
          >
            {copied ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
          </button>
        </div>
        <div className="flex justify-end pt-2">
          <button
            type="button"
            onClick={() => setRevealed(null)}
            className="min-h-8 px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold rounded-lg"
          >
            I Have Safely Saved It
          </button>
        </div>
      </Modal>

      <ConfirmDialog
        open={pending !== null}
        title={
          pending?.kind === 'self'
            ? 'Rotate the token this console is using?'
            : pending?.kind === 'revoke'
              ? 'Revoke admin token?'
              : 'Rotate admin token?'
        }
        message={
          pending?.kind === 'self'
            ? 'The token in this browser is replaced immediately and stays signed in here. Every other client using that token is rejected until it gets the new value.'
            : pending?.kind === 'revoke'
              ? 'The token is rejected immediately and automation using it stops. This cannot be undone.'
              : 'The previous token stops working immediately and the replacement is shown once. The actor and audit history stay the same.'
        }
        confirmLabel={pending?.kind === 'revoke' ? 'Revoke' : 'Rotate'}
        destructive={pending?.kind === 'revoke'}
        busy={busy}
        onConfirm={() => { void handleConfirmed(); }}
        onCancel={() => setPending(null)}
      />
    </div>
  );
};

interface HeaderProps {
  onRotateSelf?: () => void;
  onRefresh?: () => void;
  onCreate?: () => void;
}

const Header: React.FC<HeaderProps> = ({ onRotateSelf, onRefresh, onCreate }) => (
  <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-2 border-b border-slate-800">
    <div>
      <h1 className="text-2xl font-bold text-white tracking-tight">Admin Tokens</h1>
      <p className="text-sm text-slate-400">
        Rotate, expire and revoke the credentials that can manage this gateway — no restart required.
      </p>
    </div>
    <div className="flex flex-wrap items-center gap-2">
      {onRefresh && (
        <button
          type="button"
          onClick={onRefresh}
          className="min-h-8 px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold rounded-lg border border-slate-700/80 inline-flex items-center gap-1.5"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          Refresh
        </button>
      )}
      {onRotateSelf && (
        <button
          type="button"
          onClick={onRotateSelf}
          className="min-h-8 px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold rounded-lg border border-slate-700/80 inline-flex items-center gap-1.5"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          Rotate my token
        </button>
      )}
      {onCreate && (
        <button
          type="button"
          onClick={onCreate}
          className="min-h-8 px-3.5 py-2 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold rounded-lg shadow-md shadow-indigo-500/20 inline-flex items-center gap-1.5"
        >
          <Plus className="w-3.5 h-3.5" />
          Issue admin token
        </button>
      )}
    </div>
  </div>
);
