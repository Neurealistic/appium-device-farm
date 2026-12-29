import { ArrowDownToLine, ChevronLeft, CircleStop, Play, Search, ShieldCheck, Trash2, X } from 'lucide-react';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { IDevice } from '../../interfaces/IDevice';

interface NetFlow {
  id: string;
  method: string;
  url: string;
  host: string;
  path: string;
  scheme?: string;
  status: number;
  mime?: string;
  reqSize: number;
  respSize: number;
  ms?: number | null;
  ts: number;
  reqHeaders?: Record<string, string>;
  respHeaders?: Record<string, string>;
  error?: string;
}

interface Props {
  device: IDevice;
  onClose: () => void;
}

const origin = () => window.location.origin;
const api = (device: IDevice, path: string) =>
  `${origin()}/device-farm/api/netcap/${encodeURIComponent(device.udid)}${path}` +
  `${path.includes('?') ? '&' : '?'}host=${encodeURIComponent(device.host)}`;

const fmtSize = (n?: number) => {
  if (!n) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} kB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
};
const fmtMs = (n?: number | null) => (n == null ? '—' : n < 1000 ? `${n} ms` : `${(n / 1000).toFixed(2)} s`);
const shortName = (f: NetFlow) => {
  const p = f.path || '/';
  const q = p.split('?')[0];
  const seg = q.replace(/\/$/, '').split('/').pop();
  return seg || f.host || q;
};

const statusColor = (s: number) =>
  s === 0 ? 'text-red-400' : s >= 500 ? 'text-red-400' : s >= 400 ? 'text-amber-400' : s >= 300 ? 'text-sky-400' : 'text-emerald-400';
const methodColor = (m: string) =>
  ({ GET: 'text-sky-400', POST: 'text-emerald-400', PUT: 'text-amber-400', DELETE: 'text-red-400', PATCH: 'text-violet-400' })[m] ||
  'text-gray-400';

// DevTools-style filter: space-separated AND of terms. A term is either a
// `key:value` facet (method/status/domain/mime/type/scheme/path) or plain text
// matched against the URL. A leading `-` negates the term. e.g. `method:GET -status:200 api`.
function matchFlow(f: NetFlow, query: string): boolean {
  const toks = query.trim().split(/\s+/).filter(Boolean);
  return toks.every((t0) => {
    let t = t0;
    let neg = false;
    if (t.startsWith('-') && t.length > 1) {
      neg = true;
      t = t.slice(1);
    }
    const m = /^([a-zA-Z]+):(.*)$/.exec(t);
    let ok: boolean;
    if (m) {
      const key = m[1].toLowerCase();
      const v = m[2].toLowerCase();
      if (!v) return true;
      switch (key) {
        case 'method':
          ok = f.method.toLowerCase() === v;
          break;
        case 'status':
          ok = v.endsWith('xx') ? String(f.status).startsWith(v[0]) : String(f.status).includes(v);
          break;
        case 'domain':
        case 'host':
          ok = (f.host || '').toLowerCase().includes(v);
          break;
        case 'mime':
        case 'type':
          ok = (f.mime || '').toLowerCase().includes(v);
          break;
        case 'scheme':
          ok = (f.scheme || '').toLowerCase() === v;
          break;
        case 'path':
          ok = (f.path || '').toLowerCase().includes(v);
          break;
        default:
          ok = f.url.toLowerCase().includes(t.toLowerCase());
      }
    } else {
      ok = f.url.toLowerCase().includes(t.toLowerCase());
    }
    return neg ? !ok : ok;
  });
}

const Headers: React.FC<{ title: string; h?: Record<string, string> }> = ({ title, h }) => (
  <div className="mb-3">
    <div className="text-[11px] font-semibold text-gray-400 uppercase tracking-wide mb-1">{title}</div>
    {h && Object.keys(h).length ? (
      <div className="space-y-0.5">
        {Object.entries(h).map(([k, v]) => (
          <div key={k} className="text-[11px] break-all">
            <span className="text-violet-400">{k}: </span>
            <span className="text-gray-300">{v}</span>
          </div>
        ))}
      </div>
    ) : (
      <div className="text-[11px] text-gray-600">—</div>
    )}
  </div>
);

const NetworkPanel: React.FC<Props> = ({ device, onClose }) => {
  const [flows, setFlows] = useState<NetFlow[]>([]);
  const [running, setRunning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<NetFlow | null>(null);
  const [note, setNote] = useState<string>('');

  const esRef = useRef<EventSource | null>(null);
  const seen = useRef<Set<string>>(new Set());
  const isAndroid = device.platform === 'android';
  const listRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const [stick, setStick] = useState(true);

  const openStream = () => {
    esRef.current?.close();
    const es = new EventSource(api(device, '/stream'));
    es.addEventListener('status', (e) => {
      try {
        setRunning(!!JSON.parse((e as MessageEvent).data).running);
      } catch {
        /* noop */
      }
    });
    es.onmessage = (e) => {
      let f: NetFlow;
      try {
        f = JSON.parse(e.data);
      } catch {
        return;
      }
      if (!f.id || seen.current.has(f.id)) return;
      seen.current.add(f.id);
      setFlows((prev) => [...prev, f]);
    };
    esRef.current = es;
  };

  useEffect(() => {
    fetch(api(device, '/status'))
      .then((r) => r.json())
      .then((s) => {
        setRunning(!!s.running);
        if (s.running) openStream();
      })
      .catch(() => {});
    return () => esRef.current?.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [device.udid]);

  const start = async () => {
    setBusy(true);
    setNote('');
    try {
      const r = await fetch(api(device, '/start'), { method: 'POST' }).then((x) => x.json());
      if (r.running) {
        setRunning(true);
        openStream();
        if (isAndroid) setNote(`Proxy set on device → ${r.proxy}. HTTPS needs the mitmproxy CA trusted (one-time).`);
        else setNote(`Set the Wi-Fi proxy to ${r.hostIp}:${r.port} on the device, and trust the mitmproxy CA.`);
      } else setNote(r.error || 'Failed to start capture.');
    } finally {
      setBusy(false);
    }
  };
  const stop = async () => {
    setBusy(true);
    try {
      await fetch(api(device, '/stop'), { method: 'POST' });
      esRef.current?.close();
      setRunning(false);
    } finally {
      setBusy(false);
    }
  };
  const pushCa = async () => {
    setNote('Pushing CA…');
    try {
      const r = await fetch(api(device, '/ca-push'), { method: 'POST' }).then((x) => x.json());
      setNote(r.ok ? `CA pushed to ${r.dest}. ${r.hint}` : r.error || 'CA push failed.');
    } catch {
      setNote('CA push failed.');
    }
  };
  const clear = () => {
    setFlows([]);
    seen.current.clear();
    setSelected(null);
  };

  const shown = useMemo(() => (query.trim() ? flows.filter((f) => matchFlow(f, query)) : flows), [flows, query]);

  // Stick to the newest row only while the list is already scrolled to the bottom.
  useEffect(() => {
    const el = listRef.current;
    if (stickRef.current && el && !selected) el.scrollTop = el.scrollHeight;
  }, [shown.length, selected]);

  const onScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    stickRef.current = atBottom;
    setStick((s) => (s === atBottom ? s : atBottom));
  };

  const jumpToBottom = () => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    stickRef.current = true;
    setStick(true);
  };

  const iconBtn = 'p-1.5 rounded text-gray-400 hover:text-white hover:bg-gray-700 disabled:opacity-40';

  return (
    <div className="w-[44rem] shrink-0 border-l border-gray-800 flex flex-col bg-gray-950 min-h-0 text-left">
      {/* header */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-gray-800">
        <span className="text-sm font-semibold text-gray-200">Network capture</span>
        <span className={`w-1.5 h-1.5 rounded-full ${running ? 'bg-red-500 animate-pulse' : 'bg-gray-600'}`} />
        <span className="text-[11px] text-gray-500">
          {shown.length}/{flows.length}
        </span>
        <div className="ml-auto flex items-center gap-1">
          {running ? (
            <button
              className="flex items-center gap-1 px-2 py-1 rounded text-xs bg-red-600/90 hover:bg-red-600 text-white disabled:opacity-40"
              onClick={stop}
              disabled={busy}
            >
              <CircleStop className="w-3.5 h-3.5" /> Stop
            </button>
          ) : (
            <button
              className="flex items-center gap-1 px-2 py-1 rounded text-xs bg-emerald-600 hover:bg-emerald-700 text-white disabled:opacity-40"
              onClick={start}
              disabled={busy}
            >
              <Play className="w-3.5 h-3.5" /> Start
            </button>
          )}
          {isAndroid && (
            <button className={iconBtn} title="Push mitmproxy CA to device" onClick={pushCa}>
              <ShieldCheck className="w-4 h-4" />
            </button>
          )}
          <button
            className={`${iconBtn} ${stick ? 'text-emerald-400' : ''}`}
            title={stick ? 'Following newest — scroll up to pause' : 'Jump to newest & follow'}
            onClick={jumpToBottom}
          >
            <ArrowDownToLine className="w-4 h-4" />
          </button>
          <button className={iconBtn} title="Clear" onClick={clear}>
            <Trash2 className="w-4 h-4" />
          </button>
          <button className={iconBtn} title="Close" onClick={onClose}>
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* filter bar */}
      <div className="px-3 py-2 border-b border-gray-800">
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-gray-500 absolute left-2 top-1/2 -translate-y-1/2" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter — e.g.  method:GET  status:2xx  domain:example.com  -mime:image"
            className="w-full pl-7 pr-2 py-1 text-xs bg-gray-900 border border-gray-700 rounded text-gray-200 placeholder-gray-600 focus:outline-none focus:border-gray-500 font-mono"
          />
        </div>
      </div>

      {note && <div className="px-3 py-1.5 text-[11px] text-amber-300/90 bg-amber-500/5 border-b border-gray-800">{note}</div>}

      {/* body: list, or the detail drawer when a row is selected */}
      {selected ? (
        <div className="flex-1 min-h-0 overflow-auto">
          <div className="flex items-center gap-2 px-3 py-2 border-b border-gray-800 sticky top-0 bg-gray-950">
            <button className={iconBtn} onClick={() => setSelected(null)} title="Back">
              <ChevronLeft className="w-4 h-4" />
            </button>
            <span className={`text-xs font-semibold ${methodColor(selected.method)}`}>{selected.method}</span>
            <span className={`text-xs font-semibold ${statusColor(selected.status)}`}>{selected.status || 'ERR'}</span>
            <span className="text-[11px] text-gray-400 truncate">{selected.host}</span>
          </div>
          <div className="p-3">
            <div className="mb-3">
              <div className="text-[11px] font-semibold text-gray-400 uppercase tracking-wide mb-1">General</div>
              <div className="text-[11px] text-gray-300 break-all space-y-0.5">
                <div><span className="text-gray-500">URL: </span>{selected.url}</div>
                <div><span className="text-gray-500">Status: </span>{selected.status || 'error'}{selected.error ? ` (${selected.error})` : ''}</div>
                <div><span className="text-gray-500">MIME: </span>{selected.mime || '—'}</div>
                <div>
                  <span className="text-gray-500">Size: </span>↓ {fmtSize(selected.respSize)} · ↑ {fmtSize(selected.reqSize)}
                  <span className="text-gray-500"> · Time: </span>{fmtMs(selected.ms)}
                </div>
              </div>
            </div>
            <Headers title="Request headers" h={selected.reqHeaders} />
            <Headers title="Response headers" h={selected.respHeaders} />
          </div>
        </div>
      ) : (
        <div ref={listRef} onScroll={onScroll} className="flex-1 min-h-0 overflow-auto">
          {shown.length === 0 ? (
            <div className="text-gray-600 text-xs p-4 text-center">
              {!running && flows.length === 0
                ? 'Press Start to capture this device\u2019s traffic.'
                : flows.length === 0
                  ? 'Waiting for traffic…'
                  : 'No requests match the filter.'}
            </div>
          ) : (
            <table className="w-full text-[11px] text-gray-300">
              <thead className="sticky top-0 bg-gray-900 text-gray-500">
                <tr className="text-left">
                  <th className="font-medium px-2 py-1 w-16">Method</th>
                  <th className="font-medium px-2 py-1 w-12">Status</th>
                  <th className="font-medium px-2 py-1">Name</th>
                  <th className="font-medium px-2 py-1 w-28">Type</th>
                  <th className="font-medium px-2 py-1 w-16 text-right">Size</th>
                  <th className="font-medium px-2 py-1 w-16 text-right">Time</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((f) => (
                  <tr
                    key={f.id}
                    onClick={() => setSelected(f)}
                    className="border-t border-gray-900 hover:bg-gray-800/60 cursor-pointer"
                  >
                    <td className={`px-2 py-1 font-mono font-semibold ${methodColor(f.method)}`}>{f.method}</td>
                    <td className={`px-2 py-1 font-mono ${statusColor(f.status)}`}>{f.status || 'ERR'}</td>
                    <td className="px-2 py-1 truncate max-w-0" title={f.url}>
                      <span className="text-gray-200">{shortName(f)}</span>
                      <span className="text-gray-600"> {f.host}</span>
                    </td>
                    <td className="px-2 py-1 text-gray-500 truncate">{f.mime || '—'}</td>
                    <td className="px-2 py-1 text-right text-gray-400">{fmtSize(f.respSize)}</td>
                    <td className="px-2 py-1 text-right text-gray-400">{fmtMs(f.ms)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
};

export default NetworkPanel;
