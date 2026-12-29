import axios from 'axios';
import { IDeviceFarmSessionOptions } from '../../interfaces/IDeviceFarmSession';
import { DeviceFarmSession } from './DeviceFarmSession';
import SessionType from '../../enums/SessionType';
import log from '../../logger';

export type RemoteSessionOptions = IDeviceFarmSessionOptions & {
  baseUrl: any;
};

export class RemoteSession extends DeviceFarmSession {
  private isVideoAvailable = false;
  private baseUrl: string;
  protected saveDeviceLog = false;
  protected hasAppProfiling = false;

  constructor(options: RemoteSessionOptions) {
    super(options);
    this.baseUrl = options.baseUrl;
  }

  isVideoRecordingInProgress(): boolean {
    return this.isVideoAvailable;
  }

  getType(): SessionType {
    return SessionType.REMOTE;
  }

  getScreenShot(): Promise<string> {
    return axios({
      method: 'get',
      url: `${this.baseUrl}/session/${this.sessionId}/screenshot`,
    })
      .then((response) => (response.data ? response?.data?.value : ''))
      .catch((error) => {
        log.error(
          `Error getting screenshot for session ${this.sessionId} on node ${this.baseUrl}. Error: ${error}`,
        );
        return '';
      });
  }

  // appium-flutter-driver proxies native commands (start/stop_recording_screen) to the underlying
  // UIA2/XCUITest driver ONLY in NATIVE_APP context; in FLUTTER context they are NotYetImplemented.
  // So we switch to NATIVE_APP around the recording calls, then restore the previous context.
  private async getContext(): Promise<string | undefined> {
    return axios({
      method: 'get',
      url: `${this.baseUrl}/session/${this.sessionId}/context`,
    })
      .then((response) => response?.data?.value)
      .catch(() => undefined);
  }

  private async setContext(name: string): Promise<void> {
    await axios({
      method: 'post',
      url: `${this.baseUrl}/session/${this.sessionId}/context`,
      data: { name },
    }).catch((error) => {
      log.error(
        `Error switching to context ${name} for session ${this.sessionId} on node ${this.baseUrl}. Error: ${error}`,
      );
    });
  }

  async stopVideoRecording() {
    if (this.isVideoAvailable) {
      const previousContext = (await this.getContext()) || 'FLUTTER';
      const switched = previousContext !== 'NATIVE_APP';
      if (switched) await this.setContext('NATIVE_APP');
      try {
        const response = await axios({
          method: 'post',
          url: `${this.baseUrl}/session/${this.sessionId}/appium/stop_recording_screen`,
          data: {},
        });
        return response.status === 200 ? response?.data?.value : '';
      } catch (error) {
        log.error(
          `Error stopping video recording for session ${this.sessionId} on node ${this.baseUrl}. Error: ${error}`,
        );
        return '';
      } finally {
        if (switched) await this.setContext(previousContext);
      }
    }
    return '';
  }

  async startVideoRecording(options?: { resolution?: string; timeLimit?: number }) {
    let resolution = '1280:720';
    let size = '1280x720';
    if (options?.resolution) {
      resolution = options.resolution.replace('x', ':');
      size = options.resolution.replace(':', 'x');
    }
    const previousContext = (await this.getContext()) || 'FLUTTER';
    const switched = previousContext !== 'NATIVE_APP';
    if (switched) await this.setContext('NATIVE_APP');
    try {
      const response = await axios({
        method: 'post',
        url: `${this.baseUrl}/session/${this.sessionId}/appium/start_recording_screen`,
        data: {
          options: {
            videoType: 'libx264',
            videoFps: 10,
            videoScale: resolution,
            videoSize: size,
            timeLimit: options?.timeLimit || 1800,
            // UIA2 forceRestart (default true) kills existing screenrecord first and waits for it
            // to stop; on emulators that terminate check times out -> 500. We start fresh, so skip it.
            forceRestart: false,
          },
        },
      });
      this.isVideoAvailable = response.status === 200;
    } catch (error) {
      log.error(
        `Error starting video recording for session ${this.sessionId} on node ${this.baseUrl}. Error: ${error}`,
      );
    } finally {
      if (switched) await this.setContext(previousContext);
    }
  }

  async startDeviceLog() {
    this.saveDeviceLog = true;
  }

  async getDeviceLogs() {
    if (this.saveDeviceLog) {
      const url = new URL(this.baseUrl);
      return axios({
        method: 'get',
        url: `${url.origin}/device-farm/api/dashboard/session/${this.sessionId}/device_logs`,
      })
        .then((response) => response.data.logs)
        .catch((err) => {
          log.error(
            `Unable to save device log for session ${this.sessionId} on node ${this.baseUrl}`,
          );
          log.error(err);
          return null;
        });
    }
    return null;
  }

  async startAppProfiling(): Promise<boolean> {
    const url = new URL(this.baseUrl);
    this.hasAppProfiling = await axios({
      method: 'get',
      url: `${url.origin}/device-farm/api/dashboard/session/${this.sessionId}/start_app_profiling`,
    })
      .then((response) => true)
      .catch((error) => {
        log.error(
          `Unable to start app profiling for session ${this.sessionId} on node ${this.baseUrl}. Error: ${error}`,
        );
        return false;
      });
    return this.hasAppProfiling;
  }

  async stopAppProfiling(): Promise<any> {
    const url = new URL(this.baseUrl);
    if (this.hasAppProfiling) {
      return axios({
        method: 'get',
        url: `${url.origin}/device-farm/api/dashboard/session/${this.sessionId}/app_profiling`,
      })
        .then((response) => response.data)
        .catch((err) => {
          log.error(
            `Unable to save app profiling for session ${this.sessionId} on node ${this.baseUrl}`,
          );
          log.error(err);
          return [];
        });
    }
    return null;
  }
}
