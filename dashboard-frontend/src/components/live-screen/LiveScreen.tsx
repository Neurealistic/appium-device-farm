import React, { forwardRef, useEffect, useRef } from 'react';
import { IDevice } from '../../interfaces/IDevice';
import { H264Player, hasWebCodecs } from './h264-player';

const origin = () => window.location.origin;

interface LiveScreenProps {
  device: IDevice;
  className?: string;
  alt?: string;
  tabIndex?: number;
  draggable?: boolean;
  onPointerDown?: React.PointerEventHandler;
  onPointerUp?: React.PointerEventHandler;
  onKeyDown?: React.KeyboardEventHandler;
}

function assignRef(ref: React.ForwardedRef<HTMLElement>, el: HTMLElement | null) {
  if (!ref) return;
  if (typeof ref === 'function') ref(el);
  else (ref as React.MutableRefObject<HTMLElement | null>).current = el;
}

/**
 * One live-screen element for a device.
 *   - Android / iOS + WebCodecs -> a <canvas> fed by a low-latency H.264 stream
 *     (Android via `screenrecord`, iOS via `idb video-stream`).
 *   - no WebCodecs / other       -> the MJPEG screenshot stream in an <img> (fallback).
 * The ref is forwarded to whichever element is rendered, so callers can measure
 * it (getBoundingClientRect) and attach pointer/keyboard handlers uniformly.
 */
const LiveScreen = forwardRef<HTMLElement, LiveScreenProps>(function LiveScreen(
  { device, className, alt, ...rest },
  ref,
) {
  const h264Platform =
    device.platform === 'android' || device.platform === 'ios' || device.platform === 'tvos';
  const useH264 = h264Platform && hasWebCodecs() && !device.offline;

  const mjpegUrl =
    `${origin()}/device-farm/api/live/${encodeURIComponent(device.udid)}` +
    `?host=${encodeURIComponent(device.host)}&platform=${device.platform}`;
  const h264Url =
    `${origin()}/device-farm/api/live-h264/${encodeURIComponent(device.udid)}` +
    `?host=${encodeURIComponent(device.host)}`;
  const snapUrl =
    `${origin()}/device-farm/api/snapshot/${encodeURIComponent(device.udid)}` +
    `?host=${encodeURIComponent(device.host)}`;

  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (!useH264) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const player = new H264Player(canvas, h264Url, snapUrl);
    player.start();
    return () => player.stop();
  }, [useH264, h264Url, snapUrl]);

  if (useH264) {
    // Pre-size from the device's own resolution so the box has the right aspect
    // before the first frame arrives (the player resets it to the real frame size).
    const w = parseInt(String(device.width), 10) || 1080;
    const h = parseInt(String(device.height), 10) || 2280;
    return (
      <canvas
        ref={(el) => {
          canvasRef.current = el;
          assignRef(ref, el);
        }}
        width={w}
        height={h}
        className={className}
        {...rest}
      />
    );
  }

  return (
    <img
      ref={(el) => assignRef(ref, el)}
      src={mjpegUrl}
      alt={alt}
      className={className}
      loading="lazy"
      {...rest}
    />
  );
});

export default LiveScreen;
