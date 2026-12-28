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
import { tmpdir } from 'os';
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
    await execP(IDB, [
      'ui', 'swipe', ...udid,
      `${px(body.nx1, w)}`, `${px(body.ny1, h)}`, `${px(body.nx2, w)}`, `${px(body.ny2, h)}`,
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

// Android low-latency H.264 live stream: a continuous raw Annex-B elementary
// stream over a chunked HTTP response. `screenrecord` caps a single capture at
// 180s, so segments are chained back-to-back for the lifetime of the connection.
async function liveH264Stream(req: Request, res: Response) {
  const { udid } = req.params;
  const host = req.query.host as string | undefined;
  const device = await getDevice({ udid: [udid], filterByHost: host });
  if (!device) return res.status(404).send('device not found');
  if (device.platform !== 'android') return res.status(501).send('h264 live is android-only');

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

  const size = androidVideoSize(device);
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

  const spawnSegment = () => {
    if (!alive) return;
    const args = [
      '-s', device.udid, 'exec-out', 'screenrecord',
      '--output-format=h264', '--bit-rate', SR_BITRATE, '--time-limit', String(SR_SEGMENT_S),
    ];
    if (size) args.push('--size', size);
    args.push('-');

    const c = spawn(ADB, args);
    child = c;
    if (!c.stdout) {
      log.warn(`screenrecord produced no stdout for ${udid}`);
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
      /* screenrecord prints status to stderr; ignore */
    });
    c.on('close', () => {
      if (child === c) child = null;
      if (alive) setTimeout(spawnSegment, 40); // chain to dodge the 180s cap
    });
    c.on('error', (e: any) => {
      log.warn(`screenrecord failed for ${udid}: ${e.message}`);
      if (alive) setTimeout(spawnSegment, 500);
    });
  };
  spawnSegment();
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
    await controlDevice(device, action, req.body || {});
    res.json({ success: true });
  } catch (e: any) {
    log.warn(`control ${action} failed for ${udid}: ${e.message}`);
    res.status(500).json({ success: false, error: e.message });
  }
}

function register(router: Router) {
  router.get('/live/:udid', liveStream);
  router.get('/live-h264/:udid', liveH264Stream);
  router.get('/snapshot/:udid', snapshot);
  router.post('/control/:udid/:action', controlAction);
}

export default { register };
