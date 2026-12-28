import { ChevronLeft, FileText, Home, Network, Square, Video, X } from 'lucide-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import DeviceFarmApiService from '../../api-service';
import { IDevice } from '../../interfaces/IDevice';
import LiveScreen from '../live-screen/LiveScreen';
import LogsPanel from './LogsPanel';
import NetworkPanel from './NetworkPanel';

type DevTool = 'logs' | 'network';

interface DeviceControlProps {
  device: IDevice;
  onClose: () => void;
  // Called after block/unblock so the grid can refresh its flags.
  onChanged?: () => void;
}

type Mode = 'idle' | 'mine' | 'busy';

const origin = () => window.location.origin;

// POST a control command to the farm. These routes are added on the server side
// (Phase B). Until then they 404 harmlessly and the preview still streams.
async function control(
  udid: string,
  action: 'tap' | 'swipe' | 'key' | 'text',
  device: IDevice,
  body: Record<string, unknown>,
): Promise<void> {
  const url =
    `${origin()}/device-farm/api/control/${encodeURIComponent(udid)}/${action}` +
    `?host=${encodeURIComponent(device.host)}&platform=${device.platform}`;
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (e) {
    // swallow — control is best-effort; the preview keeps running
    console.error('control error', action, e);
  }
}

const DeviceControl: React.FC<DeviceControlProps> = ({ device, onClose, onChanged }) => {
  const isAndroid = device.platform === 'android';
  const mode: Mode = device.busy ? 'busy' : device.userBlocked ? 'mine' : 'idle';
  const controllable = mode === 'mine';

  const imgRef = useRef<HTMLElement>(null);
  const down = useRef<{ x: number; y: number; t: number } | null>(null);
  const typeBuf = useRef<string>('');
  const typeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [busyAction, setBusyAction] = useState(false);
  const [tool, setTool] = useState<DevTool | null>(null);

  // --- reserve / release via the existing farm endpoints ---
  const takeControl = async () => {
    setBusyAction(true);
    try {
      await DeviceFarmApiService.blockDevice(device.udid, device.host);
      onChanged?.();
    } finally {
      setBusyAction(false);
    }
  };
  const release = async () => {
    setBusyAction(true);
    try {
      await DeviceFarmApiService.unblockDevice(device.udid, device.host);
      onChanged?.();
    } finally {
      setBusyAction(false);
    }
  };

  // --- normalized coords from a pointer event over the live image ---
  const norm = (e: React.PointerEvent) => {
    const el = imgRef.current;
    if (!el) return { nx: 0, ny: 0 };
    const r = el.getBoundingClientRect();
    return {
      nx: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
      ny: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)),
    };
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (!controllable) return;
    const { nx, ny } = norm(e);
    down.current = { x: nx, y: ny, t: Date.now() };
    imgRef.current?.focus();
  };

  const onPointerUp = (e: React.PointerEvent) => {
    if (!controllable || !down.current) return;
    const { nx, ny } = norm(e);
    const start = down.current;
    down.current = null;
    const movedPx =
      Math.hypot(nx - start.x, ny - start.y) * (imgRef.current?.clientWidth || 1);
    if (movedPx < 10) {
      control(device.udid, 'tap', device, { nx, ny });
    } else {
      control(device.udid, 'swipe', device, {
        nx1: start.x,
        ny1: start.y,
        nx2: nx,
        ny2: ny,
        ms: Math.min(800, Math.max(120, Date.now() - start.t)),
      });
    }
  };

  // --- keyboard: buffer printable chars, flush specials immediately ---
  const flushText = useCallback(() => {
    if (typeBuf.current) {
      control(device.udid, 'text', device, { text: typeBuf.current });
      typeBuf.current = '';
    }
  }, [device]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!controllable) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key;
    if (k.length === 1) {
      e.preventDefault();
      typeBuf.current += k;
      if (typeTimer.current) clearTimeout(typeTimer.current);
      typeTimer.current = setTimeout(flushText, 120);
      return;
    }
    const special: Record<string, string> = {
      Backspace: 'BACKSPACE',
      Enter: 'ENTER',
      Tab: 'TAB',
    };
    if (special[k]) {
      e.preventDefault();
      flushText();
      control(device.udid, 'key', device, { key: special[k] });
    }
  };

  useEffect(() => {
    const onEsc = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onEsc);
    return () => window.removeEventListener('keydown', onEsc);
  }, [onClose]);

  const navBtn =
    'flex items-center justify-center gap-1 px-3 py-2 rounded-md bg-gray-700 text-gray-200 ' +
    'hover:bg-gray-600 disabled:opacity-40 disabled:cursor-not-allowed text-sm';

  return (
    <div
      className="fixed inset-0 z-[100] bg-black/70 flex items-center justify-center p-4"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        className={`bg-gray-900 rounded-lg shadow-2xl w-full max-h-[92vh] overflow-hidden flex flex-col transition-[max-width] ${
          tool ? 'max-w-[95rem]' : 'max-w-5xl'
        }`}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3 border-b border-gray-800">
          <div className="flex items-center gap-3">
            <span className="text-lg font-semibold" style={{ color: '#ffc200' }}>
              {device.name || device.udid}
            </span>
            <span className="text-xs text-gray-400 font-mono">{device.udid}</span>
            <span
              className={`px-2 py-0.5 rounded text-xs font-semibold ${
                mode === 'busy'
                  ? 'text-amber-400 bg-amber-400/10'
                  : mode === 'mine'
                    ? 'text-emerald-400 bg-emerald-400/10'
                    : 'text-gray-400 bg-gray-400/10'
              }`}
            >
              {mode === 'busy' ? 'In test — view only' : mode === 'mine' ? 'You are in control' : 'Idle'}
            </span>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-full text-gray-400 hover:text-white hover:bg-gray-800"
            aria-label="Close"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body: screen (left) + controls / future devtools (right) */}
        <div className="flex flex-1 min-h-0">
          {/* Live screen + on-screen nav bar (like a phone's) */}
          <div className="flex-1 min-w-0 flex flex-col items-center justify-center bg-black p-3 gap-3">
            <LiveScreen
              ref={imgRef}
              device={device}
              alt={`${device.name || device.udid} live screen`}
              tabIndex={0}
              onPointerDown={onPointerDown}
              onPointerUp={onPointerUp}
              onKeyDown={onKeyDown}
              draggable={false}
              className={`max-h-[70vh] w-auto object-contain rounded select-none outline-none ${
                controllable ? 'cursor-crosshair ring-2 ring-emerald-500/60' : ''
              }`}
            />

            {/* Navigation bar below the screen — Home always centered. iOS shows
                only Home (no hardware Back / Recents). */}
            <div className="grid grid-cols-3 items-center gap-8 px-6 py-1.5 rounded-xl bg-gray-800/80 border border-gray-700">
              <div className="flex justify-start">
                {isAndroid && (
                  <button
                    className={navBtn}
                    disabled={!controllable}
                    onClick={() => control(device.udid, 'key', device, { key: 'BACK' })}
                    title="Back"
                  >
                    <ChevronLeft className="w-5 h-5" />
                  </button>
                )}
              </div>
              <div className="flex justify-center">
                <button
                  className={navBtn}
                  disabled={!controllable}
                  onClick={() => control(device.udid, 'key', device, { key: 'HOME' })}
                  title="Home"
                >
                  <Home className="w-5 h-5" />
                </button>
              </div>
              <div className="flex justify-end">
                {isAndroid && (
                  <button
                    className={navBtn}
                    disabled={!controllable}
                    onClick={() => control(device.udid, 'key', device, { key: 'APP_SWITCH' })}
                    title="Recents"
                  >
                    <Square className="w-5 h-5" />
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* DevTools details panel (opens on the right when a tool is picked) */}
          {tool === 'logs' && <LogsPanel device={device} onClose={() => setTool(null)} />}
          {tool === 'network' && <NetworkPanel device={device} onClose={() => setTool(null)} />}

          {/* Right rail */}
          <div className="w-64 shrink-0 border-l border-gray-800 flex flex-col">
            <div className="p-3 flex flex-col gap-2">
              {mode !== 'mine' ? (
                <button
                  onClick={takeControl}
                  disabled={mode === 'busy' || busyAction || device.offline}
                  className="w-full px-3 py-2.5 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white font-medium text-sm disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  Take control
                </button>
              ) : (
                <button
                  onClick={release}
                  disabled={busyAction}
                  className="w-full px-3 py-2.5 rounded-md bg-gray-700 hover:bg-gray-600 text-gray-100 font-medium text-sm"
                >
                  Release
                </button>
              )}

              <p className="text-xs text-gray-500 pt-1 leading-relaxed">
                {controllable
                  ? 'Click = tap · drag = swipe · type with your keyboard.'
                  : mode === 'busy'
                    ? 'Device is running a test — view only.'
                    : 'Take control to interact.'}
              </p>
            </div>

            {/* DevTools launchers */}
            <div className="mt-auto border-t border-gray-800 p-3">
              <div className="text-xs font-semibold text-gray-400 mb-2">DevTools</div>
              <div className="flex flex-col gap-1.5">
                <button
                  onClick={() => setTool((t) => (t === 'logs' ? null : 'logs'))}
                  className={`flex items-center gap-2 px-2 py-1.5 rounded text-xs ${
                    tool === 'logs'
                      ? 'bg-gray-700 text-white ring-1 ring-emerald-500/50'
                      : 'bg-gray-800 text-gray-300 hover:bg-gray-700'
                  }`}
                >
                  <FileText className="w-3.5 h-3.5" />
                  App logs
                </button>
                <button
                  onClick={() => setTool((t) => (t === 'network' ? null : 'network'))}
                  className={`flex items-center gap-2 px-2 py-1.5 rounded text-xs ${
                    tool === 'network'
                      ? 'bg-gray-700 text-white ring-1 ring-emerald-500/50'
                      : 'bg-gray-800 text-gray-300 hover:bg-gray-700'
                  }`}
                >
                  <Network className="w-3.5 h-3.5" />
                  Network capture
                </button>
                <div
                  className="flex items-center gap-2 px-2 py-1.5 rounded bg-gray-800 text-xs text-gray-300 opacity-50"
                >
                  <Video className="w-3.5 h-3.5" />
                  Record
                  <span className="ml-auto text-[10px] text-gray-500">soon</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default DeviceControl;
