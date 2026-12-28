import { ArrowDownToLine, Pause, Play, Search, Trash2, X } from 'lucide-react';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { IDevice } from '../../interfaces/IDevice';

interface LogLine {
  seq: number;
  raw: string;
  level: string; // V D I W E F S
  tag?: string;
  ts?: string;
  msg?: string;
}

interface Props {
  device: IDevice;
  onClose: () => void;
}

const MAX_LINES = 5000;

// Android log levels (iOS lines come through as I/D/E/F best-effort).
const LEVELS = ['V', 'D', 'I', 'W', 'E', 'F'] as const;

const LEVEL_STYLE: Record<string, string> = {
  V: 'text-gray-500',
  D: 'text-sky-400',
  I: 'text-gray-300',
  W: 'text-amber-400',
  E: 'text-red-400',
  F: 'text-red-500 font-semibold',
  S: 'text-gray-500 italic',
};

const origin = () => window.location.origin;

const LogsPanel: React.FC<Props> = ({ device, onClose }) => {
  const [lines, setLines] = useState<LogLine[]>([]);
  const [query, setQuery] = useState('');
  const [pkg, setPkg] = useState('');
  const [active, setActive] = useState<Set<string>>(new Set(LEVELS));
  const [paused, setPaused] = useState(false);
  const [stick, setStick] = useState(true);
  const [connected, setConnected] = useState(false);

  const seq = useRef(0);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);

  // (re)connect the SSE stream when the device or the server-side package filter changes.
  useEffect(() => {
    const p = pkg.trim();
    const url =
      `${origin()}/device-farm/api/logs/${encodeURIComponent(device.udid)}` +
      `?host=${encodeURIComponent(device.host)}${p ? `&pkg=${encodeURIComponent(p)}` : ''}`;
    const es = new EventSource(url);
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.onmessage = (ev) => {
      if (pausedRef.current) return;
      let obj: Omit<LogLine, 'seq'>;
      try {
        obj = JSON.parse(ev.data);
      } catch {
        return;
      }
      setLines((prev) => {
        const next = prev.length >= MAX_LINES ? prev.slice(prev.length - MAX_LINES + 1) : prev.slice();
        next.push({ seq: seq.current++, ...obj });
        return next;
      });
    };
    return () => es.close();
    // reconnect only when udid/host/pkg changes (debounced by the input's own cadence)
  }, [device.udid, device.host, pkg]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return lines.filter(
      (l) => active.has(l.level) && (!q || l.raw.toLowerCase().includes(q)),
    );
  }, [lines, query, active]);

  // Stick to the newest line only while the view is already at the bottom (DevTools-style follow).
  useEffect(() => {
    const el = scrollRef.current;
    if (stickRef.current && el) el.scrollTop = el.scrollHeight;
  }, [shown.length]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    stickRef.current = atBottom;
    setStick((s) => (s === atBottom ? s : atBottom));
  };

  const jumpToBottom = () => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    stickRef.current = true;
    setStick(true);
  };

  const toggleLevel = (lv: string) =>
    setActive((s) => {
      const n = new Set(s);
      n.has(lv) ? n.delete(lv) : n.add(lv);
      return n;
    });

  const iconBtn =
    'p-1.5 rounded text-gray-400 hover:text-white hover:bg-gray-700 disabled:opacity-40';

  return (
    <div className="w-[34rem] shrink-0 border-l border-gray-800 flex flex-col bg-gray-950 min-h-0 text-left">
      {/* header */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-gray-800">
        <span className="text-sm font-semibold text-gray-200">App logs</span>
        <span
          className={`w-1.5 h-1.5 rounded-full ${connected ? 'bg-emerald-500' : 'bg-gray-600'}`}
          title={connected ? 'streaming' : 'disconnected'}
        />
        <span className="text-[11px] text-gray-500">{shown.length}/{lines.length}</span>
        <div className="ml-auto flex items-center gap-1">
          <button className={iconBtn} title={paused ? 'Resume' : 'Pause'} onClick={() => setPaused((p) => !p)}>
            {paused ? <Play className="w-4 h-4" /> : <Pause className="w-4 h-4" />}
          </button>
          <button
            className={`${iconBtn} ${stick ? 'text-emerald-400' : ''}`}
            title={stick ? 'Following newest — scroll up to pause' : 'Jump to newest & follow'}
            onClick={jumpToBottom}
          >
            <ArrowDownToLine className="w-4 h-4" />
          </button>
          <button className={iconBtn} title="Clear" onClick={() => setLines([])}>
            <Trash2 className="w-4 h-4" />
          </button>
          <button className={iconBtn} title="Close" onClick={onClose}>
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* toolbar: search + package filter + level chips */}
      <div className="px-3 py-2 border-b border-gray-800 flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="w-3.5 h-3.5 text-gray-500 absolute left-2 top-1/2 -translate-y-1/2" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter log text…"
              className="w-full pl-7 pr-2 py-1 text-xs bg-gray-900 border border-gray-700 rounded text-gray-200 placeholder-gray-600 focus:outline-none focus:border-gray-500"
            />
          </div>
          {device.platform === 'android' && (
            <input
              value={pkg}
              onChange={(e) => setPkg(e.target.value)}
              placeholder="package (pid filter)"
              className="w-40 px-2 py-1 text-xs bg-gray-900 border border-gray-700 rounded text-gray-200 placeholder-gray-600 focus:outline-none focus:border-gray-500"
              title="Only this app's logs (adb logcat --pid). Empty = all."
            />
          )}
        </div>
        <div className="flex items-center gap-1">
          {LEVELS.map((lv) => (
            <button
              key={lv}
              onClick={() => toggleLevel(lv)}
              className={`px-1.5 py-0.5 rounded text-[11px] font-mono border ${
                active.has(lv)
                  ? `${LEVEL_STYLE[lv]} border-gray-600 bg-gray-800`
                  : 'text-gray-600 border-transparent'
              }`}
              title={`Toggle ${lv}`}
            >
              {lv}
            </button>
          ))}
        </div>
      </div>

      {/* log body */}
      <div ref={scrollRef} onScroll={onScroll} className="flex-1 min-h-0 overflow-auto font-mono text-[11px] leading-[1.45] p-2">
        {shown.length === 0 ? (
          <div className="text-gray-600 text-xs p-2">
            {lines.length === 0 ? 'Waiting for log output…' : 'No lines match the filter.'}
          </div>
        ) : (
          shown.map((l) => (
            <div key={l.seq} className="whitespace-pre-wrap break-all hover:bg-gray-900/60">
              {l.ts && <span className="text-gray-600">{l.ts.slice(6)} </span>}
              <span className={`${LEVEL_STYLE[l.level] || 'text-gray-300'} font-semibold`}>{l.level} </span>
              {l.tag && <span className="text-violet-400">{l.tag}: </span>}
              <span className={LEVEL_STYLE[l.level] || 'text-gray-300'}>{l.msg ?? l.raw}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
};

export default LogsPanel;
