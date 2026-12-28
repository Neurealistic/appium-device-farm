/**
 * Low-latency H.264 live player for Android devices.
 *
 * The farm streams a raw Annex-B H.264 elementary stream (device-side hardware
 * encoder via `adb screenrecord`) over a chunked HTTP response. This class pulls
 * that stream, splits it into NAL units, groups them into access units and feeds
 * them to a WebCodecs `VideoDecoder`, painting each decoded frame onto a canvas.
 *
 * Compared with the per-frame PNG `screencap` stream (~0.3 fps on a high-res real
 * device) this gives a smooth ~30 fps view, which is what a SauceLabs-style live
 * screen needs. iOS (and any browser without WebCodecs) keeps the MJPEG fallback.
 */

// WebCodecs types are not in every TS lib target — keep them loose on purpose so
// the suite compiles regardless of the configured `lib`.
/* eslint-disable @typescript-eslint/no-explicit-any */

export function hasWebCodecs(): boolean {
  return typeof (globalThis as any).VideoDecoder !== 'undefined';
}

const hex2 = (n: number) => n.toString(16).padStart(2, '0');

export class H264Player {
  private ctx: CanvasRenderingContext2D | null;
  private decoder: any = null;
  private codec = '';
  private needKey = true;
  private configuring = false;
  private queue: { data: Uint8Array; key: boolean }[] = [];
  private sps: Uint8Array | null = null;
  private pps: Uint8Array | null = null;
  private ts = 0;
  private running = false;
  private posterDrawn = false;
  private buf = new Uint8Array(0);
  private abort: AbortController | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private canvas: HTMLCanvasElement,
    private url: string,
    private snapUrl?: string,
  ) {
    this.ctx = canvas.getContext('2d');
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.loadPoster();
    void this.connect();
  }

  // Paint the current screen immediately so a static device isn't a black box
  // while we wait for screenrecord's first (motion-triggered) frame.
  private async loadPoster() {
    if (!this.snapUrl) return;
    try {
      const resp = await fetch(this.snapUrl, { cache: 'no-store' });
      if (!resp.ok || !this.running || this.posterDrawn) return;
      const bmp = await createImageBitmap(await resp.blob());
      if (!this.running || this.posterDrawn) {
        bmp.close?.();
        return;
      }
      this.canvas.width = bmp.width;
      this.canvas.height = bmp.height;
      this.ctx?.drawImage(bmp, 0, 0);
      bmp.close?.();
    } catch {
      /* poster is best-effort */
    }
  }

  stop(): void {
    this.running = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    try {
      this.abort?.abort();
    } catch {
      /* noop */
    }
    try {
      this.reader?.cancel();
    } catch {
      /* noop */
    }
    this.closeDecoder();
  }

  // ---- decoder lifecycle ----
  private closeDecoder() {
    try {
      if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    } catch {
      /* noop */
    }
    this.decoder = null;
  }

  private onFrame = (frame: any) => {
    try {
      this.posterDrawn = true; // a real frame wins over the poster from here on
      const w = frame.displayWidth || frame.codedWidth;
      const h = frame.displayHeight || frame.codedHeight;
      if (w && h && (this.canvas.width !== w || this.canvas.height !== h)) {
        this.canvas.width = w;
        this.canvas.height = h;
      }
      this.ctx?.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
    } finally {
      frame.close();
    }
  };

  private async ensureDecoder(spsNal: Uint8Array) {
    // sps bytes: [00 00 01][0x67 nal-header][profile][constraints][level]...
    const profile = spsNal[4];
    const constraints = spsNal[5];
    const level = spsNal[6];
    const codec = 'avc1.' + hex2(profile) + hex2(constraints) + hex2(level);
    if (this.decoder && this.codec === codec && this.decoder.state === 'configured') return;
    if (this.configuring) return;
    this.configuring = true;

    // An unsupported config fails asynchronously via the error callback, not by a
    // throw — so pick a supported one up front with isConfigSupported(). Hardware
    // is preferred when available, otherwise software (e.g. headless Chromium).
    const VideoDecoderCtor = (globalThis as any).VideoDecoder;
    const candidates = [
      { codec, optimizeForLatency: true, hardwareAcceleration: 'prefer-hardware' },
      { codec, optimizeForLatency: true },
      { codec },
    ];
    let chosen: any = null;
    for (const cfg of candidates) {
      try {
        const s = await VideoDecoderCtor.isConfigSupported(cfg);
        if (s && s.supported) {
          chosen = cfg;
          break;
        }
      } catch {
        /* try next */
      }
    }
    this.configuring = false;
    if (!this.running) return;
    if (!chosen) return this.reconnect();

    this.closeDecoder();
    this.codec = codec;
    this.needKey = true;
    this.decoder = new VideoDecoderCtor({ output: this.onFrame, error: () => this.reconnect() });
    try {
      this.decoder.configure(chosen);
    } catch {
      return this.reconnect();
    }
    this.pump();
  }

  // Access units are queued and decoded once the (async-configured) decoder is
  // ready, so the first keyframe is never dropped while configure resolves.
  private feed(data: Uint8Array, key: boolean) {
    this.queue.push({ data, key });
    if (this.queue.length > 240) {
      const lastKey = this.queue.map((q) => q.key).lastIndexOf(true);
      if (lastKey > 0) this.queue = this.queue.slice(lastKey);
    }
    this.pump();
  }

  private pump() {
    if (!this.decoder || this.decoder.state !== 'configured') return;
    const Chunk = (globalThis as any).EncodedVideoChunk;
    while (this.queue.length) {
      const item = this.queue[0];
      if (this.needKey && !item.key) {
        this.queue.shift(); // drop deltas until the first keyframe
        continue;
      }
      try {
        this.decoder.decode(
          new Chunk({ type: item.key ? 'key' : 'delta', timestamp: this.ts, data: item.data }),
        );
        this.ts += 33333; // ~30 fps, microseconds — monotonic is all WebCodecs needs
        if (item.key) this.needKey = false;
        this.queue.shift();
      } catch {
        this.reconnect();
        return;
      }
    }
  }

  // ---- Annex-B parsing ----
  private append(chunk: Uint8Array) {
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf, 0);
    merged.set(chunk, this.buf.length);
    this.buf = merged;
  }

  private parse() {
    const b = this.buf;
    const starts: number[] = [];
    let i = 0;
    while (i + 3 <= b.length) {
      if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1) {
        starts.push(i);
        i += 3;
      } else {
        i++;
      }
    }
    if (starts.length < 2) return; // need at least one complete NAL
    for (let s = 0; s < starts.length - 1; s++) {
      this.onNAL(b.subarray(starts[s], starts[s + 1]));
    }
    this.buf = b.subarray(starts[starts.length - 1]); // keep the trailing partial NAL
  }

  private onNAL(nal: Uint8Array) {
    const type = nal[3] & 0x1f; // byte after the 3-byte start code
    if (type === 7) {
      this.sps = nal;
      void this.ensureDecoder(nal);
      return;
    }
    if (type === 8) {
      this.pps = nal;
      return;
    }
    if (type === 5 || type === 1) {
      const key = type === 5;
      let data: Uint8Array;
      if (key && this.sps && this.pps) {
        data = new Uint8Array(this.sps.length + this.pps.length + nal.length);
        data.set(this.sps, 0);
        data.set(this.pps, this.sps.length);
        data.set(nal, this.sps.length + this.pps.length);
      } else {
        data = nal;
      }
      this.feed(data, key);
    }
    // AUD(9), SEI(6) and others are ignored
  }

  // ---- transport ----
  private async connect() {
    this.abort = new AbortController();
    this.buf = new Uint8Array(0);
    this.sps = this.pps = null;
    this.queue = [];
    this.needKey = true;
    try {
      const resp = await fetch(this.url, { signal: this.abort.signal, cache: 'no-store' });
      if (!resp.ok || !resp.body) return this.reconnect();
      this.reader = resp.body.getReader();
      for (;;) {
        const { done, value } = await this.reader.read();
        if (done || !this.running) break;
        if (value && value.length) {
          this.append(value);
          this.parse();
        }
      }
    } catch {
      /* aborted or network error — fall through to reconnect */
    }
    if (this.running) this.reconnect();
  }

  private reconnect() {
    if (!this.running) return;
    if (this.reconnectTimer) return; // one pending reconnect at a time
    try {
      this.abort?.abort();
    } catch {
      /* noop */
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.running) void this.connect();
    }, 400);
  }
}
