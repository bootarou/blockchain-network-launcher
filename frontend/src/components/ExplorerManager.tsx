import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useTranslation } from '../i18n';
import {
  Globe,
  Play,
  Square,
  Hammer,
  ExternalLink,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import { api } from '../lib/api';
import type { PresetConfig } from '../constants';

interface ExplorerManagerProps {
  config: PresetConfig;
  nodeRunning: boolean;
}

type ExplorerStatus = 'not-built' | 'building' | 'stopped' | 'running' | 'error';

export function ExplorerManager({ config, nodeRunning }: ExplorerManagerProps) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<ExplorerStatus>('not-built');
  const [loading, setLoading] = useState(false);

  // Public = official network preset only. networkType is NOT a reliable
  // signal here: custom networks also use the testnet network identifier
  // (networkType: 'testnet'), so it is consulted only when preset is unset.
  const isPublicPreset =
    config.preset === 'testnet' ||
    config.preset === 'mainnet' ||
    (!config.preset && (config.networkType === 'testnet' || config.networkType === 'mainnet'));

  // Pre-fill namespace config from user's preset
  const defaultNsName =
    isPublicPreset
      ? 'symbol.xym'
      : config.baseNamespace && config.nemesisMosaics?.[0]?.name
        ? `${config.baseNamespace}.${config.nemesisMosaics[0].name}`
        : 'symbol.xym';
  const defaultDiv = isPublicPreset ? '6' : String(config.nemesisMosaics?.[0]?.divisibility ?? 6);
  const defaultNetworkName = isPublicPreset ? String(config.preset) : (config.baseNamespace || '');

  const [nsName, setNsName] = useState(defaultNsName);
  const [nsId, setNsId] = useState('');
  const [divisibility, setDivisibility] = useState(defaultDiv);
  const [networkName, setNetworkName] = useState(defaultNetworkName);
  const [externalHost, setExternalHost] = useState('');
  const [nsEdited, setNsEdited] = useState(false);
  const [divEdited, setDivEdited] = useState(false);
  const [networkNameEdited, setNetworkNameEdited] = useState(false);
  const modeRef = useRef<'public' | 'custom'>(isPublicPreset ? 'public' : 'custom');

  // Authoritative network currency resolved by the backend (works on joined
  // nodes too, where the UI config has no baseNamespace / nemesisMosaics).
  const [liveCurrency, setLiveCurrency] = useState<{ name: string; divisibility: number } | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await api.getNodeStats();
        const name = res?.currency?.name;
        if (!cancelled && typeof name === 'string' && name.includes('.')) {
          setLiveCurrency({ name, divisibility: Number(res.currency.divisibility ?? 6) });
        }
      } catch { /* ignore — fall back to config-based defaults */ }
    })();
    return () => { cancelled = true; };
  }, [nodeRunning]);

  // ── Poll explorer status ─────────────────────────────────────────────
  const fetchStatus = useCallback(async () => {
    try {
      const res = await api.getExplorerStatus();
      if (res?.status) setStatus(res.status as ExplorerStatus);
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    fetchStatus();
    const iv = setInterval(fetchStatus, 5000);
    return () => clearInterval(iv);
  }, [fetchStatus]);

  // Auto-compute namespace ID from name
  useEffect(() => {
    if (!nsName.trim()) { setNsId(''); return; }
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const res = await api.computeNamespaceId(nsName.trim());
        if (!cancelled && res?.namespaceId) setNsId(res.namespaceId);
      } catch { /* ignore */ }
    }, 300);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [nsName]);

  // Update namespace defaults when preset config changes
  useEffect(() => {
    const mode: 'public' | 'custom' = isPublicPreset ? 'public' : 'custom';
    const modeChanged = modeRef.current !== mode;
    if (modeChanged) {
      modeRef.current = mode;
      setNsEdited(false);
      setDivEdited(false);
      setNetworkNameEdited(false);
    }

    const ns =
      isPublicPreset
        ? 'symbol.xym'
        : liveCurrency?.name
          ? liveCurrency.name
          : config.baseNamespace && config.nemesisMosaics?.[0]?.name
            ? `${config.baseNamespace}.${config.nemesisMosaics[0].name}`
            : 'symbol.xym';
    const div = isPublicPreset
      ? '6'
      : liveCurrency
        ? String(liveCurrency.divisibility)
        : String(config.nemesisMosaics?.[0]?.divisibility ?? 6);
    if (!nsEdited || modeChanged) setNsName(ns);
    if (!divEdited || modeChanged) setDivisibility(div);

    if (isPublicPreset) {
      if (!networkNameEdited || modeChanged) setNetworkName(String(config.preset || config.networkType || 'testnet'));
    } else {
      const base = liveCurrency?.name?.split('.')[0] || config.baseNamespace;
      if (base && (!networkNameEdited || modeChanged)) setNetworkName(base);
    }
  }, [config.preset, config.baseNamespace, config.nemesisMosaics, isPublicPreset, liveCurrency]);

  // ── Handlers ─────────────────────────────────────────────────────────
  const handleBuild = async () => {
    setLoading(true);
    try {
      await api.buildExplorer();
      // Status will update via polling
    } catch { /* ignore */ }
    setLoading(false);
  };

  const handleStart = async () => {
    setLoading(true);
    try {
      await api.startExplorer({
        namespaceName: nsName,
        divisibility,
        port: config.explorerPort || 8090,
        networkName,
        externalHost: externalHost.trim() || undefined,
      });
    } catch { /* ignore */ }
    setTimeout(() => setLoading(false), 2000);
  };

  const handleStop = async () => {
    setLoading(true);
    try {
      await api.stopExplorer();
    } catch { /* ignore */ }
    setTimeout(() => setLoading(false), 2000);
  };

  const port = config.explorerPort || 8090;

  return (
    <div className="bg-zinc-900 border border-zinc-800 rounded-2xl p-6 shadow-xl space-y-4">
      <h2 className="text-xl font-bold flex items-center gap-2">
        <Globe className="w-5 h-5 text-indigo-400" />
        {t('explorer.title')}
      </h2>

      {/* ── Status indicator ── */}
      <div className="flex items-center gap-3">
        <span
          className={`w-2.5 h-2.5 rounded-full ${
            status === 'running'
              ? 'bg-emerald-400 animate-pulse'
              : status === 'building'
                ? 'bg-amber-400 animate-pulse'
                : status === 'stopped'
                  ? 'bg-zinc-500'
                  : status === 'error'
                    ? 'bg-red-400'
                    : 'bg-zinc-700'
          }`}
        />
        <span className="text-sm text-zinc-400">
          {t(`explorer.status.${status}`)}
        </span>
        {status === 'running' && (
          <a
            href={`http://${window.location.hostname}:${port}/explorer-smd/`}
            target="_blank"
            rel="noopener noreferrer"
            className="ml-auto flex items-center gap-1.5 text-sm text-indigo-400 hover:text-indigo-300 transition-colors"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            {t('explorer.open')}
          </a>
        )}
      </div>

      {/* ── Building progress banner ── */}
      {status === 'building' && (
        <div className="flex items-center gap-3 bg-amber-950/20 border border-amber-800/30 rounded-lg px-4 py-3">
          <Loader2 className="w-5 h-5 text-amber-400 animate-spin flex-shrink-0" />
          <div>
            <div className="text-sm text-amber-300">{t('explorer.buildingTitle')}</div>
            <div className="text-xs text-zinc-500">{t('explorer.buildingHint')}</div>
          </div>
        </div>
      )}

      {/* ── Network config inputs ── */}
      {status !== 'building' && (
        <div className="space-y-3">
          <div className="text-xs text-zinc-500 font-medium">
            {t('explorer.networkConfig')}
          </div>

          {/* Network display name */}
          <div>
            <label className="block text-xs text-zinc-500 mb-1">
              {t('explorer.networkName')}
              <span className="ml-1 text-indigo-400/60">{t('explorer.networkNameHint')}</span>
            </label>
            <input
              type="text"
              value={networkName}
              onChange={(e) => {
                setNetworkNameEdited(true);
                setNetworkName(e.target.value);
              }}
              disabled={status === 'running'}
              placeholder="My Network"
              className="w-full text-sm bg-zinc-950 border border-zinc-700 rounded-lg px-3 py-2 text-zinc-300 disabled:opacity-50 focus:outline-none focus:border-indigo-500/50"
            />
          </div>

          {/* External host for outside access */}
          <div>
            <label className="block text-xs text-zinc-500 mb-1">
              {t('explorer.externalHost')}
              <span className="ml-1 text-indigo-400/60">{t('explorer.externalHostHint')}</span>
            </label>
            <input
              type="text"
              value={externalHost}
              onChange={(e) => setExternalHost(e.target.value)}
              disabled={status === 'running'}
              autoComplete="off"
              placeholder="192.168.0.31"
              className="w-full text-sm bg-zinc-950 border border-zinc-700 rounded-lg px-3 py-2 text-zinc-300 disabled:opacity-50 focus:outline-none focus:border-indigo-500/50 font-mono"
            />
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs text-zinc-500 mb-1">
                {t('explorer.namespaceName')}
              </label>
              <input
                type="text"
                value={nsName}
                onChange={(e) => {
                  setNsEdited(true);
                  setNsName(e.target.value);
                }}
                disabled={status === 'running'}
                className="w-full text-sm bg-zinc-950 border border-zinc-700 rounded-lg px-3 py-2 text-zinc-300 disabled:opacity-50 focus:outline-none focus:border-indigo-500/50"
              />
            </div>
            <div>
              <label className="block text-xs text-zinc-500 mb-1">
                {t('explorer.namespaceId')}
                <span className="ml-1 text-indigo-400/60">{t('explorer.autoComputed')}</span>
              </label>
              <input
                type="text"
                value={nsId}
                readOnly
                className="w-full text-sm bg-zinc-950 border border-zinc-700 rounded-lg px-3 py-2 text-zinc-500 font-mono cursor-default focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-xs text-zinc-500 mb-1">
                {t('explorer.divisibility')}
              </label>
              <input
                type="number"
                value={divisibility}
                onChange={(e) => {
                  setDivEdited(true);
                  setDivisibility(e.target.value);
                }}
                disabled={status === 'running'}
                min={0}
                max={6}
                className="w-full text-sm bg-zinc-950 border border-zinc-700 rounded-lg px-3 py-2 text-zinc-300 disabled:opacity-50 focus:outline-none focus:border-indigo-500/50"
              />
            </div>
          </div>
        </div>
      )}

      {/* ── Action buttons ── */}
      <div className="flex flex-wrap gap-3 pt-2">
        {/* Build (when not built or error) */}
        {(status === 'not-built' || status === 'error') && (
          <button
            onClick={handleBuild}
            disabled={loading}
            className="flex items-center gap-2 px-5 py-2.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-lg font-medium transition-colors"
          >
            {loading ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Hammer className="w-4 h-4" />
            )}
            {t('explorer.build')}
          </button>
        )}

        {/* Start + Rebuild (when stopped) */}
        {status === 'stopped' && (
          <>
            <button
              onClick={handleStart}
              disabled={loading || !nodeRunning}
              title={!nodeRunning ? t('explorer.nodeRequired') : ''}
              className="flex items-center gap-2 px-5 py-2.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white rounded-lg font-medium transition-colors"
            >
              {loading ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Play className="w-4 h-4" />
              )}
              {t('explorer.start')}
            </button>
            <button
              onClick={handleBuild}
              disabled={loading}
              className="flex items-center gap-2 px-4 py-2 hover:bg-zinc-800 text-zinc-400 rounded-lg text-sm transition-colors border border-zinc-700"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              {t('explorer.rebuild')}
            </button>
          </>
        )}

        {/* Stop (when running) */}
        {status === 'running' && (
          <button
            onClick={handleStop}
            disabled={loading}
            className="flex items-center gap-2 px-5 py-2.5 bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white rounded-lg font-medium transition-colors"
          >
            {loading ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Square className="w-4 h-4 fill-current" />
            )}
            {t('explorer.stop')}
          </button>
        )}

        {/* Node not running hint */}
        {!nodeRunning && status === 'stopped' && (
          <span className="text-xs text-amber-400 self-center">
            {t('explorer.nodeRequired')}
          </span>
        )}
      </div>
    </div>
  );
}
