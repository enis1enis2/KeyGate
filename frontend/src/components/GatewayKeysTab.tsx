import React, { useState } from 'react';
import { 
  Lock, 
  Plus, 
  Trash2, 
  Copy, 
  Check, 
  ShieldCheck, 
  BookOpen,
  AlertTriangle,
  RefreshCw
} from 'lucide-react';
import type { GatewayKey, ModelAlias } from '../types';
import {
  bulkRotateGatewayKeys,
  createGatewayKey,
  revokeGatewayKey,
  deleteGatewayKey,
  rotateGatewayKey,
  setGatewayKeyExpiry,
  errorMessage,
} from '../api';
import { expiringSoon, expiryInfo } from '../tokenExpiry';
import { Modal } from './Modal';
import { ConfirmDialog } from './ConfirmDialog';

interface GatewayKeysTabProps {
  gatewayKeys: GatewayKey[];
  aliases: ModelAlias[];
  onRefresh: () => void;
}

export const GatewayKeysTab: React.FC<GatewayKeysTabProps> = ({ gatewayKeys, aliases, onRefresh }) => {
  const [showAddModal, setShowAddModal] = useState(false);
  const [name, setName] = useState('');
  const [rpmLimit, setRpmLimit] = useState(0);
  const [tpmLimit, setTpmLimit] = useState(0);
  const [expiresInDays, setExpiresInDays] = useState(0);
  const [allowedPools, setAllowedPools] = useState<string[]>([]);

  // One-time token reveal modal
  const [newlyCreatedToken, setNewlyCreatedToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<{ kind: 'revoke' | 'delete' | 'rotate'; id: string } | null>(null);
  const [isActing, setIsActing] = useState(false);
  const [expiryEditor, setExpiryEditor] = useState<{ id: string; name: string } | null>(null);
  const [expiryDays, setExpiryDays] = useState('30');
  const [isSavingExpiry, setIsSavingExpiry] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [bulkConfirm, setBulkConfirm] = useState(false);
  const [bulkTokens, setBulkTokens] = useState<Array<{ id: string; name: string; token: string }> | null>(null);

  const activeKeys = gatewayKeys.filter((key) => key.is_active);
  const expiringKeys = expiringSoon(activeKeys);

  const toggleSelected = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((entry) => entry !== id) : [...prev, id]));
  };

  const togglePool = (pool: string) => {
    setAllowedPools((prev) =>
      prev.includes(pool) ? prev.filter((p) => p !== pool) : [...prev, pool]
    );
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;

    setIsSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await createGatewayKey({
        name: name.trim(),
        rpm_limit: Number(rpmLimit) || 0,
        tpm_limit: Number(tpmLimit) || 0,
        expires_in_days: expiresInDays > 0 ? Number(expiresInDays) : undefined,
        allowed_aliases: allowedPools.length > 0 ? allowedPools : undefined,
      });
      setNewlyCreatedToken(res.token);
      setShowAddModal(false);
      setName('');
      setRpmLimit(0);
      setTpmLimit(0);
      setExpiresInDays(0);
      setAllowedPools([]);
      onRefresh();
    } catch (err) {
      setErrorMsg(`Error creating token: ${errorMessage(err)}`);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleConfirmedAction = async () => {
    if (!pendingAction) return;
    setIsActing(true);
    try {
      if (pendingAction.kind === 'revoke') await revokeGatewayKey(pendingAction.id);
      else if (pendingAction.kind === 'rotate') {
        const res = await rotateGatewayKey(pendingAction.id);
        setNewlyCreatedToken(res.token);
      } else await deleteGatewayKey(pendingAction.id);
      setPendingAction(null);
      onRefresh();
    } catch (err) {
      setErrorMsg(errorMessage(err));
    } finally {
      setIsActing(false);
    }
  };

  const handleBulkRotate = async () => {
    if (selectedIds.length === 0) return;
    setIsActing(true);
    setErrorMsg(null);
    try {
      const res = await bulkRotateGatewayKeys(selectedIds);
      setBulkTokens(res.rotated.map(({ id, name, token }) => ({ id, name, token })));
      setSelectedIds([]);
      setBulkConfirm(false);
      onRefresh();
    } catch (err) {
      setErrorMsg(errorMessage(err));
    } finally {
      setIsActing(false);
    }
  };

  const openExpiryEditor = (key: GatewayKey) => {
    setExpiryEditor({ id: key.id, name: key.name });
    setExpiryDays(
      key.expires_at ? String(Math.max(1, Math.ceil((key.expires_at - Date.now()) / 86_400_000))) : '30'
    );
    setErrorMsg(null);
  };

  const handleSetExpiry = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!expiryEditor) return;
    setIsSavingExpiry(true);
    setErrorMsg(null);
    try {
      await setGatewayKeyExpiry(expiryEditor.id, Math.max(0, parseInt(expiryDays, 10) || 0));
      setExpiryEditor(null);
      onRefresh();
    } catch (err) {
      setErrorMsg(errorMessage(err));
    } finally {
      setIsSavingExpiry(false);
    }
  };

  const handleCopy = (text: string) => {
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="space-y-6">
      {/* Header & Add Button */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 pb-2 border-b border-slate-800">
        <div>
          <h1 className="text-2xl font-bold text-white tracking-tight">Gateway Bearer Keys</h1>
          <p className="text-sm text-slate-400">Issue authorized Bearer tokens for agents, apps, and any OpenAI-compatible client</p>
        </div>
        <button
          onClick={() => setShowAddModal(true)}
          className="flex items-center gap-2 px-3.5 py-2 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold rounded-lg shadow-md shadow-indigo-500/20 transition-all"
        >
          <Plus className="w-3.5 h-3.5" />
          Generate Gateway Key
        </button>
      </div>

      {/* Quick Integration Banner */}
      <div className="bg-gradient-to-r from-indigo-950/40 via-purple-950/30 to-slate-900 border border-indigo-500/30 rounded-xl p-5 shadow-lg space-y-3">
        <div className="flex items-center gap-2 text-indigo-400">
          <BookOpen className="w-5 h-5" />
          <h2 className="text-sm font-bold text-white uppercase tracking-wider">
            Quick Integration: Point Any OpenAI Client Here
          </h2>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs font-mono">
          <div className="bg-slate-950/70 p-3 rounded-lg border border-slate-800 space-y-1">
            <span className="text-slate-400 block uppercase text-[10px]">OpenAI SDK / LangChain / n8n:</span>
            <div className="text-slate-300">API Key: <span className="text-indigo-400">Your Gateway Key (kg-live-...)</span></div>
            <div className="text-slate-300">Base URL: <span className="text-emerald-400">http://keygate:3000/v1</span></div>
          </div>
          <div className="bg-slate-950/70 p-3 rounded-lg border border-slate-800 space-y-1">
            <span className="text-slate-400 block uppercase text-[10px]">Generic Passthrough HTTP:</span>
            <div className="text-slate-300">URL: <span className="text-cyan-400">http://keygate:3000/v1/passthrough/{"{provider}"}/*</span></div>
            <div className="text-slate-300">Header: <span className="text-slate-400">Authorization: Bearer kg-live-...</span></div>
          </div>
        </div>
      </div>

      {expiringKeys.length > 0 && (
        <div
          role="status"
          className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-200"
        >
          <span className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 flex-shrink-0" />
            {expiringKeys.length === 1
              ? '1 active gateway key expires within 7 days.'
              : `${expiringKeys.length} active gateway keys expire within 7 days.`}
          </span>
          <button
            type="button"
            onClick={() => setSelectedIds(expiringKeys.map((key) => key.id))}
            className="min-h-8 px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-100 font-semibold transition-colors"
          >
            Select expiring keys
          </button>
        </div>
      )}

      {/* Keys List */}
      <div className="bg-slate-900/60 rounded-xl border border-slate-800/80 overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Lock className="w-4 h-4 text-indigo-400" />
            <h2 className="text-sm font-bold text-white uppercase tracking-wider">Issued Gateway Tokens</h2>
          </div>
          {selectedIds.length > 0 && (
            <button
              type="button"
              onClick={() => setBulkConfirm(true)}
              className="min-h-8 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Rotate selected ({selectedIds.length})
            </button>
          )}
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs font-mono">
            <thead>
              <tr className="bg-slate-950/60 text-slate-400 border-b border-slate-800 uppercase tracking-wider text-[11px]">
                <th className="py-3 px-4 w-10">
                  <input
                    type="checkbox"
                    aria-label="Select all active gateway keys"
                    checked={activeKeys.length > 0 && selectedIds.length === activeKeys.length}
                    onChange={(event) => setSelectedIds(event.target.checked ? activeKeys.map((key) => key.id) : [])}
                    className="rounded border-slate-700 bg-slate-950 text-indigo-600 focus:ring-0"
                  />
                </th>
                <th className="py-3 px-4">Key Name</th>
                <th className="py-3 px-4">Masked Token</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4">Rate Limits</th>
                <th className="py-3 px-4">Pool Scope</th>
                <th className="py-3 px-4">Expires</th>
                <th className="py-3 px-4">Created</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {gatewayKeys.map((k) => (
                <tr key={k.id} className="hover:bg-slate-800/30 transition-colors">
                  <td className="py-3 px-4">
                    <input
                      type="checkbox"
                      aria-label={`Select gateway key ${k.name}`}
                      disabled={!k.is_active}
                      checked={selectedIds.includes(k.id)}
                      onChange={() => toggleSelected(k.id)}
                      className="rounded border-slate-700 bg-slate-950 text-indigo-600 focus:ring-0 disabled:opacity-30"
                    />
                  </td>
                  <td className="py-3 px-4 font-sans font-semibold text-white">
                    {k.name}
                  </td>
                  <td className="py-3 px-4 text-slate-300 font-mono">
                    {k.masked_token}
                  </td>
                  <td className="py-3 px-4">
                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                      k.is_active 
                        ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20' 
                        : 'bg-rose-500/10 text-rose-400 border border-rose-500/20'
                    }`}>
                      {k.is_active ? 'Active' : 'Revoked'}
                    </span>
                  </td>
                  <td className="py-3 px-4 text-slate-400">
                    RPM: {k.rpm_limit > 0 ? k.rpm_limit : '∞'} | TPM: {k.tpm_limit > 0 ? k.tpm_limit : '∞'}
                  </td>
                  <td className="py-3 px-4">
                    {k.allowed_aliases.includes('*') || k.allowed_aliases.length === 0 ? (
                      <span className="text-slate-400">All pools</span>
                    ) : (
                      <div className="flex flex-wrap gap-1">
                        {k.allowed_aliases.map((p) => (
                          <span
                            key={p}
                            className="px-1.5 py-0.5 rounded bg-indigo-500/10 text-indigo-300 border border-indigo-500/20 text-[10px] font-semibold"
                          >
                            {p}
                          </span>
                        ))}
                      </div>
                    )}
                  </td>
                  <td className="py-3 px-4 text-slate-400">
                    <span
                      className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-semibold ${expiryInfo(k.expires_at).className}`}
                    >
                      {expiryInfo(k.expires_at).label}
                    </span>
                  </td>
                  <td className="py-3 px-4 text-slate-400">
                    {new Date(k.created_at).toLocaleDateString()}
                  </td>
                  <td className="py-3 px-4 text-right">
                    <div className="flex items-center justify-end gap-2">
                      {k.is_active && (
                        <>
                          <button
                            onClick={() => setPendingAction({ kind: 'rotate', id: k.id })}
                            className="min-h-6 px-2.5 py-1 rounded bg-slate-800 hover:bg-indigo-900/40 text-slate-300 hover:text-indigo-300 text-xs transition-colors inline-flex items-center gap-1"
                            title="Rotate token"
                          >
                            <RefreshCw className="w-3 h-3" />
                            Rotate
                          </button>
                          <button
                            onClick={() => openExpiryEditor(k)}
                            className="min-h-6 px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs transition-colors"
                          >
                            Expiry
                          </button>
                          <button
                            onClick={() => setPendingAction({ kind: 'revoke', id: k.id })}
                            className="min-h-6 px-2.5 py-1 rounded bg-slate-800 hover:bg-rose-900/40 text-slate-300 hover:text-rose-400 text-xs transition-colors"
                          >
                            Revoke
                          </button>
                        </>
                      )}
                      <button
                        onClick={() => setPendingAction({ kind: 'delete', id: k.id })}
                        className="min-h-6 min-w-6 p-1.5 rounded text-slate-400 hover:text-rose-400 transition-colors inline-flex items-center justify-center"
                        title="Delete"
                        aria-label={`Delete gateway key ${k.name}`}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Token Reveal Modal */}
      <Modal
        open={newlyCreatedToken !== null}
        onClose={() => setNewlyCreatedToken(null)}
        title="Save Your Gateway Token Now"
        widthClassName="max-w-lg"
      >
        <div className="flex items-center gap-2 text-emerald-400">
          <ShieldCheck className="w-6 h-6" />
          <span className="text-xs font-semibold">One-time secret</span>
        </div>
        <p className="text-xs text-slate-300">
          This is the only time this token will ever be displayed in plain text. Please copy it and save it in your OpenAI credential or password vault.
        </p>

        <div className="bg-slate-950 p-3 rounded-lg border border-slate-800 flex items-center justify-between gap-3 font-mono text-xs text-emerald-400 break-all">
          <span>{newlyCreatedToken}</span>
          <button
            onClick={() => newlyCreatedToken && handleCopy(newlyCreatedToken)}
            aria-label="Copy gateway token"
            className="min-h-8 min-w-8 p-1.5 rounded bg-slate-800 hover:bg-slate-700 text-white flex-shrink-0 inline-flex items-center justify-center"
          >
            {copied ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
          </button>
        </div>

        <div className="flex justify-end pt-2">
          <button
            onClick={() => setNewlyCreatedToken(null)}
            className="min-h-8 px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold rounded-lg shadow-md transition-colors"
          >
            I Have Safely Saved It
          </button>
        </div>
      </Modal>

      {/* Generate Token Modal */}
      <Modal
        open={showAddModal}
        onClose={() => setShowAddModal(false)}
        title="Generate Gateway Bearer Token"
        widthClassName="max-w-md"
      >
        {errorMsg && (
          <div role="alert" className="text-xs text-rose-400 bg-rose-950/20 border border-rose-900/40 p-2.5 rounded-lg flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 flex-shrink-0" />
            {errorMsg}
          </div>
        )}

        <form onSubmit={handleCreate} className="space-y-4">
              <div>
                <label htmlFor="gateway-key-name" className="block text-xs font-semibold text-slate-300 mb-1">Key Name / Client ID:</label>
                <input
                  id="gateway-key-name"
                  name="gateway-key-name"
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Production AI Agent"
                  required
                  className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-white focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="gateway-key-rpm" className="block text-xs font-semibold text-slate-300 mb-1">RPM Limit:</label>
                  <input
                    id="gateway-key-rpm"
                    name="gateway-key-rpm"
                    type="number"
                    value={rpmLimit}
                    onChange={(e) => setRpmLimit(parseInt(e.target.value, 10) || 0)}
                    placeholder="0 = unlimited"
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-white"
                  />
                </div>
                <div>
                  <label htmlFor="gateway-key-expires" className="block text-xs font-semibold text-slate-300 mb-1">Expires In (Days):</label>
                  <input
                    id="gateway-key-expires"
                    name="gateway-key-expires"
                    type="number"
                    value={expiresInDays}
                    onChange={(e) => setExpiresInDays(parseInt(e.target.value, 10) || 0)}
                    placeholder="0 = never"
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-white"
                  />
                </div>
              </div>

              <div>
                <label htmlFor="gateway-key-tpm" className="block text-xs font-semibold text-slate-300 mb-1">TPM Limit:</label>
                <input
                  id="gateway-key-tpm"
                  name="gateway-key-tpm"
                  type="number"
                  value={tpmLimit}
                  onChange={(e) => setTpmLimit(parseInt(e.target.value, 10) || 0)}
                  placeholder="0 = unlimited"
                  className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-white"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">
                  Pool Scope {allowedPools.length > 0 ? `(${allowedPools.length} selected)` : ''}
                </label>
                <div className="max-h-40 overflow-y-auto border border-slate-800 rounded-lg p-2 space-y-1 bg-slate-950">
                  <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={allowedPools.length === 0}
                      onChange={() => setAllowedPools([])}
                      className="rounded border-slate-800 bg-slate-950 text-indigo-600 focus:ring-0"
                    />
                    All pools (unrestricted)
                  </label>
                  {aliases.length === 0 ? (
                    <div className="text-[11px] text-slate-400 px-1 py-1">No pools defined yet — create one under AI Pools.</div>
                  ) : (
                    aliases.map((a) => (
                      <label key={a.id} className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={allowedPools.includes(a.alias_name)}
                          onChange={() => togglePool(a.alias_name)}
                          className="rounded border-slate-800 bg-slate-950 text-indigo-600 focus:ring-0"
                        />
                        <span className="font-mono">{a.alias_name}</span>
                      </label>
                    ))
                  )}
                </div>
                <span className="text-[10px] text-slate-400 block mt-1">
                  Requests for a pool outside this scope are rejected with <span className="font-mono text-rose-400">403 model_not_allowed</span>
                </span>
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setShowAddModal(false)}
                  className="min-h-8 px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold rounded-lg"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="min-h-8 px-4 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-semibold rounded-lg shadow-md"
                >
                  {isSubmitting ? 'Generating...' : 'Generate Token'}
                </button>
              </div>
        </form>
      </Modal>

      <Modal
        open={expiryEditor !== null}
        onClose={() => setExpiryEditor(null)}
        title={`Set expiry — ${expiryEditor?.name ?? ''}`}
        widthClassName="max-w-sm"
      >
        <form onSubmit={handleSetExpiry} className="space-y-4">
          {errorMsg && (
            <div role="alert" className="text-xs text-rose-400 bg-rose-950/20 border border-rose-900/40 p-2.5 rounded-lg">
              {errorMsg}
            </div>
          )}
          <div>
            <label htmlFor="gateway-key-expiry-days" className="block text-xs font-semibold text-slate-300 mb-1">
              Expires in (days):
            </label>
            <input
              id="gateway-key-expiry-days"
              name="gateway-key-expiry-days"
              type="number"
              min={0}
              value={expiryDays}
              onChange={(e) => setExpiryDays(e.target.value)}
              className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-white focus:border-indigo-500 focus:outline-none"
            />
            <span className="text-[10px] text-slate-400 block mt-1">0 removes the expiry; the key then never expires.</span>
          </div>
          <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
            <button
              type="button"
              onClick={() => setExpiryEditor(null)}
              className="min-h-8 px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold rounded-lg"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSavingExpiry}
              className="min-h-8 px-4 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-semibold rounded-lg"
            >
              {isSavingExpiry ? 'Saving...' : 'Save Expiry'}
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={bulkTokens !== null}
        onClose={() => setBulkTokens(null)}
        title="New gateway tokens — save them now"
        widthClassName="max-w-2xl"
      >
        <div className="flex items-center gap-2 text-amber-300">
          <AlertTriangle className="w-5 h-5" />
          <span className="text-xs font-semibold">
            Every previous token in this batch stops working immediately.
          </span>
        </div>
        <p className="text-xs text-slate-300">
          These are the only copies of the new secrets. Copy each one into the client or vault that
          used the old token; they cannot be shown again.
        </p>
        <div className="space-y-2 max-h-72 overflow-y-auto">
          {(bulkTokens ?? []).map((entry) => (
            <div key={entry.id} className="bg-slate-950 p-3 rounded-lg border border-slate-800 space-y-1">
              <div className="text-[11px] font-semibold text-slate-300">{entry.name}</div>
              <div className="flex items-center justify-between gap-3 font-mono text-[11px] text-emerald-400 break-all">
                <span>{entry.token}</span>
                <button
                  type="button"
                  onClick={() => handleCopy(entry.token)}
                  aria-label={`Copy token for ${entry.name}`}
                  className="min-h-8 min-w-8 p-1.5 rounded bg-slate-800 hover:bg-slate-700 text-white flex-shrink-0 inline-flex items-center justify-center"
                >
                  {copied ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
                </button>
              </div>
            </div>
          ))}
        </div>
        <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-800">
          <button
            type="button"
            onClick={() =>
              handleCopy((bulkTokens ?? []).map((entry) => `${entry.name}: ${entry.token}`).join('\n'))
            }
            className="min-h-8 px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold rounded-lg inline-flex items-center gap-1.5"
          >
            <Copy className="w-3.5 h-3.5" />
            Copy all
          </button>
          <button
            type="button"
            onClick={() => setBulkTokens(null)}
            className="min-h-8 px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold rounded-lg"
          >
            I Have Saved Them
          </button>
        </div>
      </Modal>

      <ConfirmDialog
        open={bulkConfirm}
        title="Rotate selected gateway keys?"
        message={`${selectedIds.length} token${selectedIds.length === 1 ? '' : 's'} stop working immediately. The replacement tokens are shown once; scopes, limits and history stay with each key.`}
        confirmLabel={`Rotate ${selectedIds.length}`}
        busy={isActing}
        onConfirm={() => { void handleBulkRotate(); }}
        onCancel={() => setBulkConfirm(false)}
      />

      <ConfirmDialog
        open={pendingAction !== null}
        title={
          pendingAction?.kind === 'rotate'
            ? 'Rotate gateway token?'
            : pendingAction?.kind === 'revoke'
              ? 'Revoke gateway key?'
              : 'Delete gateway key?'
        }
        message={
          pendingAction?.kind === 'rotate'
            ? 'The current token stops working immediately and the new token is shown once. Scopes, limits and history stay on this key.'
            : pendingAction?.kind === 'revoke'
              ? 'Clients using this token will be rejected immediately. The key stays in the list as revoked.'
              : 'This permanently deletes the key record. Clients using its token will be rejected immediately.'
        }
        confirmLabel={
          pendingAction?.kind === 'rotate'
            ? 'Rotate'
            : pendingAction?.kind === 'revoke'
              ? 'Revoke'
              : 'Delete'
        }
        destructive
        busy={isActing}
        onConfirm={() => { void handleConfirmedAction(); }}
        onCancel={() => setPendingAction(null)}
      />
    </div>
  );
};
