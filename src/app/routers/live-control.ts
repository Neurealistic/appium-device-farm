/**
 * Live view + remote control routes (re-added on the fork after v12 removed the
 * in-dashboard live stream / remote control).
 *
 *   GET  /device-farm/api/live/:udid            -> multipart MJPEG screen stream
 *   POST /device-farm/api/control/:udid/:action -> tap | swipe | key | text
 *
 * Android is driven with `adb`, iOS (sim + real device) with `idb`. The screen
 * poll uses `adb exec-out screencap` / `xcrun simctl io screenshot` (sim) /
 * `idb screenshot` (real iOS). Commands run on the host that owns the device:
 * for a device on another node the request is forwarded to that node's server.
 */
import { Request, Response, Router } from 'express';
import { execFile, spawn, ChildProcess } from 'child_process';
import net from 'net';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { promises as fsp } from 'fs';
import axios from 'axios';
import { getDevice } from '../../data-service/device-service';
import { IDevice } from '../../interfaces/IDevice';
import { DevicePlugin } from '../../plugin';
import log from '../../logger';

const ADB =
  process.env.DF_ADB ||
  (process.env.ANDROID_HOME ? join(process.env.ANDROID_HOME, 'platform-tools', 'adb') : 'adb');
const XCRUN = process.env.DF_XCRUN || '/usr/bin/xcrun';
const IDB = process.env.DF_IDB || 'idb';
const FRAME_MS = Number(process.env.DF_FRAME_MS || 400);

// Android low-latency H.264 live (device-side hardware encoder via `screenrecord`).
const SR_BITRATE = process.env.DF_SR_BITRATE || '6000000';
const SR_SEGMENT_S = Number(process.env.DF_SR_SEGMENT_S || 170); // < screenrecord's 180s hard cap
const SR_MAXSIZE = Number(process.env.DF_SR_MAXSIZE || 900); // cap the long edge to keep latency low

// iOS low-latency H.264 live via `idb video-stream` (continuous, no 180s cap).
const IOS_SCALE = process.env.DF_IOS_SCALE || '0.5'; // source scale factor (0-1) to keep latency low
const IOS_FPS = process.env.DF_IOS_FPS ?? '30'; // fixed fps for smooth video; '' or '0' => idb dynamic fps
const IOS_SWIPE_DELTA = Number(process.env.DF_IOS_SWIPE_DELTA || 12); // smaller = more touch points = smoother drag
const IDB_COMPANION = process.env.DF_IDB_COMPANION || 'idb_companion';
const IOS_COMPANION_IDLE = Number(process.env.DF_IOS_COMPANION_IDLE || 1800); // companion self-exits when idle

// idb's CLI talks to a per-udid `idb_companion` gRPC server over a unix socket; it does
// NOT auto-spawn one, and a dead companion leaves a stale socket that refuses connections.
// So before any idb stream/control we make sure a live companion owns that socket. The
// socket dir is HARD-CODED by the idb CLI to /tmp/idb (NOT os.tmpdir(), which is
// /var/folders/.../T on macOS), so the companion must bind exactly there.
const IDB_SOCK_DIR = process.env.DF_IDB_SOCK_DIR || '/tmp/idb';
const companionSock = (udid: string) => join(IDB_SOCK_DIR, `${udid}_companion.sock`);
const companions = new Map<string, ChildProcess>();
const companionLocks = new Map<string, Promise<void>>();

function sockLive(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(path);
    let settled = false;
    const done = (v: boolean) => {
      if (settled) return;
      settled = true;
      try {
        s.destroy();
      } catch {
        /* noop */
      }
      resolve(v);
    };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    setTimeout(() => done(false), 800);
  });
}

async function ensureIosCompanion(udid: string): Promise<void> {
  const sock = companionSock(udid);
  if (await sockLive(sock)) return;
  const inflight = companionLocks.get(udid);
  if (inflight) {
    await inflight;
    return;
  }
  const task = (async () => {
    if (await sockLive(sock)) return;
    try {
      await fsp.mkdir(IDB_SOCK_DIR, { recursive: true }); // idb CLI won't create it
      await fsp.rm(sock, { force: true }); // clear the stale socket so the companion can bind
    } catch {
      /* noop */
    }
    const c = spawn(
      IDB_COMPANION,
      ['--udid', udid, '--grpc-domain-sock', sock, '--idle-shutdown-time', String(IOS_COMPANION_IDLE)],
      { stdio: 'ignore' },
    );
    companions.set(udid, c);
    c.on('exit', () => {
      if (companions.get(udid) === c) companions.delete(udid);
    });
    c.on('error', (e: any) => log.warn(`idb_companion failed for ${udid}: ${e.message}`));
    for (let i = 0; i < 40; i++) {
      if (await sockLive(sock)) return;
      await new Promise((r) => setTimeout(r, 150));
    }
    log.warn(`idb_companion for ${udid} did not come up in time`);
  })();
  companionLocks.set(udid, task);
  try {
    await task;
  } finally {
    companionLocks.delete(udid);
  }
}

// Android keyevent map + iOS HID keycodes for the nav / editing keys.
const ANDROID_KEYS: Record<string, string> = {
  HOME: 'KEYCODE_HOME',
  BACK: 'KEYCODE_BACK',
  APP_SWITCH: 'KEYCODE_APP_SWITCH',
  ENTER: 'KEYCODE_ENTER',
  BACKSPACE: 'KEYCODE_DEL',
  TAB: 'KEYCODE_TAB',
};
const IOS_HID: Record<string, string> = { ENTER: '40', BACKSPACE: '42', TAB: '43' };

function execP(
  cmd: string,
  args: string[],
  opts: { maxBuffer?: number; encoding?: 'buffer' | 'utf8' } = {},
): Promise<Buffer | string> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { maxBuffer: opts.maxBuffer || 64 * 1024 * 1024, encoding: (opts.encoding as any) || 'utf8' },
      (err, stdout) => (err ? reject(err) : resolve(stdout as any)),
    );
  });
}

const isIos = (d: IDevice) => d.platform === 'ios' || d.platform === 'tvos';

function dims(d: IDevice): { w: number; h: number } {
  const w = parseInt(String(d.width), 10);
  const h = parseInt(String(d.height), 10);
  return { w: w > 0 ? w : 0, h: h > 0 ? h : 0 };
}

const even = (n: number) => (n % 2 === 0 ? n : n - 1);

// screenrecord --size, downscaled so the long edge <= SR_MAXSIZE (aspect preserved).
function androidVideoSize(d: IDevice): string | null {
  const { w, h } = dims(d);
  if (!w || !h) return null;
  const long = Math.max(w, h);
  if (long <= SR_MAXSIZE) return `${even(w)}x${even(h)}`;
  const s = SR_MAXSIZE / long;
  return `${even(Math.round(w * s))}x${even(Math.round(h * s))}`;
}

// ---- screen capture (one PNG frame) ----
async function captureFrame(d: IDevice): Promise<Buffer> {
  if (d.platform === 'android') {
    return (await execP(ADB, ['-s', d.udid, 'exec-out', 'screencap', '-p'], {
      encoding: 'buffer',
    })) as Buffer;
  }
  // iOS: simctl for a simulator (ignores stdout on recent Xcode -> temp file),
  // idb for a real device.
  const file = join(tmpdir(), `df-live-${d.udid}.png`);
  if (d.realDevice) {
    await execP(IDB, ['screenshot', '--udid', d.udid, file]);
  } else {
    await execP(XCRUN, ['simctl', 'io', d.udid, 'screenshot', '--type=png', file]);
  }
  return fsp.readFile(file);
}

// ---- control primitives ----
async function controlDevice(d: IDevice, action: string, body: any): Promise<void> {
  const { w, h } = dims(d);
  const px = (n: number, span: number) => Math.round(Math.min(1, Math.max(0, n)) * span);

  if (d.platform === 'android') {
    if (action === 'tap') {
      await execP(ADB, ['-s', d.udid, 'shell', 'input', 'tap', `${px(body.nx, w)}`, `${px(body.ny, h)}`]);
    } else if (action === 'swipe') {
      await execP(ADB, [
        '-s', d.udid, 'shell', 'input', 'swipe',
        `${px(body.nx1, w)}`, `${px(body.ny1, h)}`, `${px(body.nx2, w)}`, `${px(body.ny2, h)}`,
        `${Math.round(body.ms || 300)}`,
      ]);
    } else if (action === 'key') {
      const kc = ANDROID_KEYS[body.key];
      if (kc) await execP(ADB, ['-s', d.udid, 'shell', 'input', 'keyevent', kc]);
    } else if (action === 'text') {
      // adb input text: space -> %s, escape shell-special chars
      const t = String(body.text || '').replace(/[ "'\\$`()&;|<>*]/g, (m) => (m === ' ' ? '%s' : '\\' + m));
      if (t) await execP(ADB, ['-s', d.udid, 'shell', 'input', 'text', t]);
    }
    return;
  }

  // iOS (sim + real device) via idb ui
  const udid = ['--udid', d.udid];
  if (action === 'tap') {
    await execP(IDB, ['ui', 'tap', ...udid, `${px(body.nx, w)}`, `${px(body.ny, h)}`]);
  } else if (action === 'swipe') {
    // --duration (mirror the real drag speed, so a flick keeps its momentum) and
    // --delta (intermediate touch points) make iOS scroll feel continuous instead of
    // a coarse 2-point jump. idb --duration is in SECONDS.
    const durS = Math.min(0.8, Math.max(0.05, Number(body.ms || 150) / 1000));
    await execP(IDB, [
      'ui', 'swipe', ...udid,
      `${px(body.nx1, w)}`, `${px(body.ny1, h)}`, `${px(body.nx2, w)}`, `${px(body.ny2, h)}`,
      '--duration', durS.toFixed(2),
      '--delta', String(IOS_SWIPE_DELTA),
    ]);
  } else if (action === 'key') {
    if (body.key === 'HOME') await execP(IDB, ['ui', 'button', ...udid, 'HOME']);
    else if (IOS_HID[body.key]) await execP(IDB, ['ui', 'key', ...udid, IOS_HID[body.key]]);
  } else if (action === 'text') {
    if (body.text) await execP(IDB, ['ui', 'text', ...udid, String(body.text)]);
  }
}

// ---- route handlers ----
async function liveStream(req: Request, res: Response) {
  const { udid } = req.params;
  const host = req.query.host as string | undefined;
  const device = await getDevice({ udid: [udid], filterByHost: host });
  if (!device) return res.status(404).send('device not found');

  // forward to the owning node if the device is remote
  if (device.nodeId !== DevicePlugin.NODE_ID) {
    try {
      const upstream = await axios.get(
        `${device.host}/device-farm/api/live/${encodeURIComponent(udid)}?host=${encodeURIComponent(device.host)}`,
        { responseType: 'stream' },
      );
      res.setHeader('Content-Type', upstream.headers['content-type'] || 'multipart/x-mixed-replace');
      upstream.data.pipe(res);
    } catch (e: any) {
      res.status(502).send(`live forward failed: ${e.message}`);
    }
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    Pragma: 'no-cache',
    Connection: 'close',
  });

  let alive = true;
  req.on('close', () => (alive = false));
  while (alive) {
    try {
      const png = await captureFrame(device);
      if (!alive) break;
      res.write(`--frame\r\nContent-Type: image/png\r\nContent-Length: ${png.length}\r\n\r\n`);
      res.write(png);
      res.write('\r\n');
    } catch (e: any) {
      log.warn(`live capture failed for ${udid}: ${e.message}`);
      await new Promise((r) => setTimeout(r, 1000));
    }
    await new Promise((r) => setTimeout(r, FRAME_MS));
  }
  res.end();
}

// Low-latency H.264 live stream: a continuous raw Annex-B elementary stream over a
// chunked HTTP response, decoded in the browser by the WebCodecs player. Android uses
// the device-side `screenrecord` encoder (whose single capture caps at 180s, so
// segments are chained back-to-back); iOS/tvOS uses `idb video-stream --format h264`
// (continuous, no cap). Any other platform has no H.264 path and uses the MJPEG stream.
async function liveH264Stream(req: Request, res: Response) {
  const { udid } = req.params;
  const host = req.query.host as string | undefined;
  const device = await getDevice({ udid: [udid], filterByHost: host });
  if (!device) return res.status(404).send('device not found');
  if (device.platform !== 'android' && !isIos(device))
    return res.status(501).send('h264 live is android/ios-only');

  // forward to the owning node if the device is remote
  if (device.nodeId !== DevicePlugin.NODE_ID) {
    try {
      const upstream = await axios.get(
        `${device.host}/device-farm/api/live-h264/${encodeURIComponent(udid)}?host=${encodeURIComponent(device.host)}`,
        { responseType: 'stream' },
      );
      res.setHeader('Content-Type', upstream.headers['content-type'] || 'video/h264');
      upstream.data.pipe(res);
    } catch (e: any) {
      res.status(502).send(`live-h264 forward failed: ${e.message}`);
    }
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'video/h264',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    Pragma: 'no-cache',
    Connection: 'close',
  });

  let alive = true;
  let child: ChildProcess | null = null;
  const stop = () => {
    alive = false;
    if (child) {
      try {
        child.kill('SIGKILL');
      } catch {
        /* noop */
      }
      child = null;
    }
  };
  req.on('close', stop);
  res.on('error', stop);

  // Pipe one encoder process's Annex-B stdout to the response with backpressure,
  // then relaunch it (segment chain on Android, reconnect on iOS) when it ends.
  const attach = (c: ChildProcess, relaunch: () => void) => {
    child = c;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (child === c) child = null;
      if (alive) relaunch();
    };
    if (!c.stdout) {
      log.warn(`live-h264 produced no stdout for ${udid}`);
      stop();
      res.end();
      return;
    }
    c.stdout.on('data', (b: Buffer) => {
      if (!alive) return;
      if (!res.write(b)) {
        c.stdout!.pause();
        res.once('drain', () => alive && c.stdout!.resume());
      }
    });
    c.stderr?.on('data', () => {
      /* encoders print status to stderr; ignore */
    });
    c.on('close', finish);
    c.on('error', (e: any) => {
      log.warn(`live-h264 encoder failed for ${udid}: ${e.message}`);
      finish();
    });
  };

  if (device.platform === 'android') {
    const size = androidVideoSize(device);
    const spawnSegment = () => {
      if (!alive) return;
      const args = [
        '-s', device.udid, 'exec-out', 'screenrecord',
        '--output-format=h264', '--bit-rate', SR_BITRATE, '--time-limit', String(SR_SEGMENT_S),
      ];
      if (size) args.push('--size', size);
      args.push('-');
      attach(spawn(ADB, args), () => setTimeout(spawnSegment, 40)); // chain to dodge the 180s cap
    };
    spawnSegment();
  } else {
    // iOS/tvOS: idb streams continuous H.264 to stdout (no 180s cap); reconnect on drop.
    // PYTHONUNBUFFERED is required: idb is a Python CLI that block-buffers stdout when it
    // is a pipe (not a TTY), so without it the encoded bytes never reach the socket.
    await ensureIosCompanion(device.udid); // idb needs a live companion to stream from
    if (!alive) return; // client may have left during companion warm-up
    const spawnIosStream = () => {
      if (!alive) return;
      const args = ['video-stream', '--format', 'h264', '--scale-factor', IOS_SCALE];
      if (IOS_FPS && IOS_FPS !== '0') args.push('--fps', IOS_FPS);
      args.push('--udid', device.udid);
      const c = spawn(IDB, args, { env: { ...process.env, PYTHONUNBUFFERED: '1' } });
      attach(c, () => setTimeout(spawnIosStream, 800));
    };
    spawnIosStream();
  }
}

// One current-screen PNG — used as the instant "poster" frame for the H.264 view,
// since screenrecord only emits on change (a static screen would otherwise be blank).
async function snapshot(req: Request, res: Response) {
  const { udid } = req.params;
  const host = req.query.host as string | undefined;
  const device = await getDevice({ udid: [udid], filterByHost: host });
  if (!device) return res.status(404).send('device not found');

  if (device.nodeId !== DevicePlugin.NODE_ID) {
    try {
      const up = await axios.get(
        `${device.host}/device-farm/api/snapshot/${encodeURIComponent(udid)}?host=${encodeURIComponent(device.host)}`,
        { responseType: 'arraybuffer' },
      );
      res.setHeader('Content-Type', 'image/png');
      res.end(Buffer.from(up.data));
    } catch (e: any) {
      res.status(502).send(`snapshot forward failed: ${e.message}`);
    }
    return;
  }

  try {
    const png = await captureFrame(device);
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    res.end(png);
  } catch (e: any) {
    res.status(500).send(`snapshot failed: ${e.message}`);
  }
}

async function controlAction(req: Request, res: Response) {
  const { udid, action } = req.params;
  const host = req.query.host as string | undefined;
  const device = await getDevice({ udid: [udid], filterByHost: host });
  if (!device) return res.status(404).send('device not found');

  if (device.nodeId !== DevicePlugin.NODE_ID) {
    try {
      await axios.post(
        `${device.host}/device-farm/api/control/${encodeURIComponent(udid)}/${action}?host=${encodeURIComponent(device.host)}`,
        req.body,
      );
      return res.json({ success: true, forwarded: true });
    } catch (e: any) {
      return res.status(502).json({ success: false, error: e.message });
    }
  }

  try {
    if (isIos(device)) await ensureIosCompanion(device.udid); // idb ui needs a live companion
    await controlDevice(device, action, req.body || {});
    res.json({ success: true });
  } catch (e: any) {
    log.warn(`control ${action} failed for ${udid}: ${e.message}`);
    res.status(500).json({ success: false, error: e.message });
  }
}

// ---- app logs (SSE) ----
// A line-oriented Server-Sent-Events stream of the device's log. Android: `adb logcat`
// (optionally filtered to an app's pid via ?pkg=). iOS sim: `simctl spawn … log stream`;
// iOS real device: `idb log`. Each line is sent as one SSE `data:` JSON event
// {raw, level, tag?, ts?} so the panel can colour by level and search the raw text.
function sseInit(res: Response) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': ok\n\n');
  (res as any).flushHeaders?.();
}

const ANDROID_LOG_RE =
  /^(\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})\s+\d+\s+\d+\s+([VDIWEFS])\s+(.*?)\s*:\s?(.*)$/;

function parseLogLine(platform: string, line: string): { raw: string; level: string; tag?: string; ts?: string } {
  if (platform === 'android') {
    const m = ANDROID_LOG_RE.exec(line);
    if (m) return { raw: line, ts: m[1], level: m[2], tag: m[3], msg: m[4] } as any;
    return { raw: line, level: 'I' };
  }
  // iOS: no stable column layout across styles — infer level from the type word.
  let level = 'I';
  if (/\bFault\b/.test(line)) level = 'F';
  else if (/\bError\b/.test(line)) level = 'E';
  else if (/\bDebug\b/.test(line)) level = 'D';
  return { raw: line, level };
}

async function resolveAndroidPids(udid: string, pkg: string): Promise<string[]> {
  try {
    const out = (await execP(ADB, ['-s', udid, 'shell', 'pidof', pkg])) as string;
    return out.trim().split(/\s+/).filter(Boolean);
  } catch {
    return [];
  }
}

async function logStream(req: Request, res: Response) {
  const { udid } = req.params;
  const host = req.query.host as string | undefined;
  const pkg = (req.query.pkg as string | undefined)?.trim();
  const device = await getDevice({ udid: [udid], filterByHost: host });
  if (!device) return res.status(404).send('device not found');

  if (device.nodeId !== DevicePlugin.NODE_ID) {
    try {
      const upstream = await axios.get(
        `${device.host}/device-farm/api/logs/${encodeURIComponent(udid)}?host=${encodeURIComponent(device.host)}${pkg ? `&pkg=${encodeURIComponent(pkg)}` : ''}`,
        { responseType: 'stream' },
      );
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      upstream.data.pipe(res);
    } catch (e: any) {
      res.status(502).send(`logs forward failed: ${e.message}`);
    }
    return;
  }

  sseInit(res);
  let alive = true;
  let child: ChildProcess | null = null;
  const ping = setInterval(() => alive && res.write(': ping\n\n'), 15000);
  const stop = () => {
    alive = false;
    clearInterval(ping);
    if (child) {
      try {
        child.kill('SIGKILL');
      } catch {
        /* noop */
      }
      child = null;
    }
  };
  req.on('close', stop);
  res.on('error', stop);

  let cmd: string;
  let args: string[];
  let env: NodeJS.ProcessEnv | undefined;
  if (device.platform === 'android') {
    cmd = ADB;
    args = ['-s', udid, 'logcat', '-v', 'threadtime', '-T', '200'];
    if (pkg) for (const p of await resolveAndroidPids(udid, pkg)) args.push(`--pid=${p}`);
  } else if (device.realDevice) {
    cmd = IDB;
    args = ['log', '--udid', udid];
    env = { ...process.env, PYTHONUNBUFFERED: '1' }; // idb is a Python CLI; unbuffer its pipe
  } else {
    cmd = XCRUN;
    args = ['simctl', 'spawn', udid, 'log', 'stream', '--style', 'compact', '--color', 'none'];
    if (pkg) args.push('--predicate', `processImagePath contains "${pkg}"`);
  }
  if (!alive) return;

  const c = spawn(cmd, args, env ? { env } : {});
  child = c;
  let buf = '';
  c.stdout?.on('data', (b: Buffer) => {
    if (!alive) return;
    buf += b.toString('utf8');
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      if (!res.write(`data: ${JSON.stringify(parseLogLine(device.platform, line))}\n\n`)) {
        c.stdout!.pause();
        res.once('drain', () => alive && c.stdout!.resume());
      }
    }
  });
  c.stderr?.on('data', () => {
    /* logcat/log print notices to stderr; ignore */
  });
  c.on('close', () => {
    if (alive) res.write(`data: ${JSON.stringify({ raw: '[log stream ended]', level: 'S' })}\n\n`);
  });
  c.on('error', (e: any) => {
    log.warn(`logs failed for ${udid}: ${e.message}`);
    stop();
  });
}

// ---- network capture (mitmproxy) ----
// Capture a device's HTTP(S) traffic by proxying it through a per-device `mitmdump`.
// A tiny mitmproxy addon prints each completed flow as one JSON line to stdout; the
// farm buffers recent flows and broadcasts them (plus the buffer on connect) over SSE.
// On Android the device's global HTTP proxy is pointed at the host automatically and
// restored on stop. Decrypting HTTPS needs the mitmproxy CA trusted on the device
// (one-time, manual on modern Android) — see /netcap/:udid/ca-push.
const MITMDUMP = process.env.DF_MITMDUMP || 'mitmdump';
const NETCAP_PORT_BASE = Number(process.env.DF_NETCAP_PORT || 8899);
const NETCAP_MAX_FLOWS = Number(process.env.DF_NETCAP_MAX_FLOWS || 2000);
const MITM_CA = join(homedir(), '.mitmproxy', 'mitmproxy-ca-cert.cer');

// mitmproxy addon: emit one JSON line per completed/failed flow (headers + metadata,
// no bodies). `print(..., flush=True)` keeps stdout line-buffered so the farm sees each
// flow immediately.
const MITM_ADDON = `
import json
from mitmproxy import http

def emit(o):
    print(json.dumps(o), flush=True)

def summarize(flow, status, err=""):
    r = flow.request
    resp = flow.response
    return {
        "type": "flow",
        "id": flow.id,
        "method": r.method,
        "scheme": r.scheme,
        "host": r.pretty_host,
        "path": r.path,
        "url": r.pretty_url,
        "status": status,
        "mime": (resp.headers.get("content-type", "").split(";")[0] if resp else ""),
        "reqSize": len(r.raw_content or b""),
        "respSize": len(resp.raw_content or b"") if resp else 0,
        "ms": int(((resp.timestamp_end or r.timestamp_start) - r.timestamp_start) * 1000) if resp and resp.timestamp_end else None,
        "ts": r.timestamp_start,
        "reqHeaders": dict(r.headers),
        "respHeaders": dict(resp.headers) if resp else {},
        "error": err,
    }

class Emit:
    def response(self, flow):
        emit(summarize(flow, flow.response.status_code))
    def error(self, flow):
        if getattr(flow, "request", None) is not None:
            emit(summarize(flow, 0, str(getattr(flow, "error", ""))))

addons = [Emit()]
`;

interface NetFlow {
  id: string;
  method: string;
  url: string;
  host: string;
  path: string;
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
interface Capture {
  proc: ChildProcess;
  port: number;
  flows: NetFlow[];
  clients: Set<Response>;
  proxyUdid?: string;
  buf: string;
}
const captures = new Map<string, Capture>();
let netcapAddonPath: string | null = null;
let netcapOffset = 0;

async function ensureMitmAddon(): Promise<string> {
  if (netcapAddonPath) return netcapAddonPath;
  const p = join(tmpdir(), 'df-mitm-emit.py');
  await fsp.writeFile(p, MITM_ADDON);
  netcapAddonPath = p;
  return p;
}

const hostIpOf = (device: IDevice): string => {
  try {
    return new URL(device.host).hostname;
  } catch {
    return String(device.host).replace(/^https?:\/\//, '').split(':')[0];
  }
};

function broadcast(cap: Capture, obj: unknown) {
  const line = `data: ${JSON.stringify(obj)}\n\n`;
  for (const c of cap.clients) {
    try {
      c.write(line);
    } catch {
      /* noop */
    }
  }
}

async function netcapStart(req: Request, res: Response) {
  const { udid } = req.params;
  const host = req.query.host as string | undefined;
  const device = await getDevice({ udid: [udid], filterByHost: host });
  if (!device) return res.status(404).json({ error: 'device not found' });
  if (device.nodeId !== DevicePlugin.NODE_ID)
    return res.status(501).json({ error: 'network capture runs on the device-owning node only' });

  const existing = captures.get(udid);
  if (existing) return res.json({ running: true, port: existing.port, proxy: existing.proxyUdid ? `${hostIpOf(device)}:${existing.port}` : null });

  const port = NETCAP_PORT_BASE + (netcapOffset++ % 100);
  const addon = await ensureMitmAddon();
  const proc = spawn(MITMDUMP, ['-q', '--listen-host', '0.0.0.0', '-p', String(port), '-s', addon], {
    env: { ...process.env, PYTHONUNBUFFERED: '1' },
  });
  const cap: Capture = { proc, port, flows: [], clients: new Set(), buf: '' };
  captures.set(udid, cap);

  proc.stdout?.on('data', (b: Buffer) => {
    cap.buf += b.toString('utf8');
    const lines = cap.buf.split('\n');
    cap.buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let flow: NetFlow;
      try {
        flow = JSON.parse(line);
      } catch {
        continue; // mitmproxy's own noise -> ignore
      }
      if ((flow as any).type !== 'flow') continue;
      cap.flows.push(flow);
      if (cap.flows.length > NETCAP_MAX_FLOWS) cap.flows.shift();
      broadcast(cap, flow);
    }
  });
  proc.stderr?.on('data', () => {
    /* mitmproxy status -> ignore */
  });
  proc.on('close', () => {
    if (captures.get(udid) === cap) captures.delete(udid);
    for (const c of cap.clients) {
      try {
        c.write(`event: status\ndata: ${JSON.stringify({ running: false })}\n\n`);
      } catch {
        /* noop */
      }
    }
  });
  proc.on('error', (e: any) => log.warn(`mitmdump failed for ${udid}: ${e.message}`));

  // Point the device at the proxy (Android: global http_proxy). iOS needs a manual
  // Wi-Fi proxy on the simulator/device, so we only report the proxy to set.
  let proxy: string | null = null;
  const ip = hostIpOf(device);
  if (device.platform === 'android') {
    try {
      await execP(ADB, ['-s', udid, 'shell', 'settings', 'put', 'global', 'http_proxy', `${ip}:${port}`]);
      cap.proxyUdid = udid;
      proxy = `${ip}:${port}`;
    } catch (e: any) {
      log.warn(`failed to set proxy on ${udid}: ${e.message}`);
    }
  }
  res.json({ running: true, port, proxy, hostIp: ip, platform: device.platform });
}

async function netcapStop(req: Request, res: Response) {
  const { udid } = req.params;
  const cap = captures.get(udid);
  if (!cap) return res.json({ running: false });
  if (cap.proxyUdid) {
    try {
      await execP(ADB, ['-s', udid, 'shell', 'settings', 'put', 'global', 'http_proxy', ':0']);
    } catch {
      /* best-effort restore */
    }
  }
  try {
    cap.proc.kill('SIGKILL');
  } catch {
    /* noop */
  }
  captures.delete(udid);
  for (const c of cap.clients) {
    try {
      c.write(`event: status\ndata: ${JSON.stringify({ running: false })}\n\n`);
    } catch {
      /* noop */
    }
  }
  res.json({ running: false });
}

function netcapStatus(req: Request, res: Response) {
  const cap = captures.get(req.params.udid);
  res.json({ running: !!cap, port: cap?.port, flows: cap?.flows.length || 0, caReady: true });
}

function netcapStream(req: Request, res: Response) {
  const { udid } = req.params;
  sseInit(res);
  const cap = captures.get(udid);
  res.write(`event: status\ndata: ${JSON.stringify({ running: !!cap, port: cap?.port })}\n\n`);
  if (cap) {
    for (const f of cap.flows) res.write(`data: ${JSON.stringify(f)}\n\n`);
    cap.clients.add(res);
  }
  const ping = setInterval(() => res.write(': ping\n\n'), 15000);
  const done = () => {
    clearInterval(ping);
    captures.get(udid)?.clients.delete(res);
  };
  req.on('close', done);
  res.on('error', done);
}

// Push the mitmproxy CA to the device so a human can install it as a user cert
// (Settings -> Security -> Install a certificate -> CA certificate). Android only.
async function netcapCaPush(req: Request, res: Response) {
  const { udid } = req.params;
  const host = req.query.host as string | undefined;
  const device = await getDevice({ udid: [udid], filterByHost: host });
  if (!device) return res.status(404).json({ error: 'device not found' });
  if (device.platform !== 'android')
    return res.status(400).json({ error: 'ca-push is Android-only; set the Wi-Fi proxy + trust the CA manually on iOS' });
  try {
    await fsp.access(MITM_CA);
  } catch {
    return res.status(404).json({ error: 'mitmproxy CA not found — run a capture once to generate it' });
  }
  const dest = '/sdcard/Download/mitmproxy-ca.cer';
  try {
    await execP(ADB, ['-s', udid, 'push', MITM_CA, dest]);
    res.json({ ok: true, dest, hint: 'Install it: Settings → Security → Install a certificate → CA certificate' });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

function register(router: Router) {
  router.get('/live/:udid', liveStream);
  router.get('/live-h264/:udid', liveH264Stream);
  router.get('/snapshot/:udid', snapshot);
  router.post('/control/:udid/:action', controlAction);
  router.get('/logs/:udid', logStream);
  router.get('/netcap/:udid/status', netcapStatus);
  router.get('/netcap/:udid/stream', netcapStream);
  router.post('/netcap/:udid/start', netcapStart);
  router.post('/netcap/:udid/stop', netcapStop);
  router.post('/netcap/:udid/ca-push', netcapCaPush);
}

export default { register };
