# appium-device-farm

---

## ⚠️ macOS setup — check host versions BEFORE installing

> Hard-won lesson building this device farm on a MacBook: **don't blindly `--latest`.** Several tools in the stack break when they are newer than the host supports, with cryptic errors. Check your host versions first, then **pin each tool to match.**

**Pre-install checklist:**

1. **macOS ↔ Xcode** (most important — a wrong pick costs a ~15 GB re-download):
   - `sw_vers -productVersion` → note your macOS (e.g. `15.3.1`).
   - Xcode must have `LSMinimumSystemVersion ≤ your macOS`. Check a candidate:
     `defaults read /Applications/Xcode-<ver>.app/Contents/Info.plist LSMinimumSystemVersion`
   - Apple's numbering jumps **16 → 26 → 27**. Verified mapping: **macOS 15.3.x → Xcode 16.4** (iOS 18.x sim). Xcode 27.x needs **macOS 26.6**, so don't use it on older macOS.
   - **Symptom of too-new Xcode:** `xcrun simctl list runtimes` is empty and iOS-runtime registration fails with a CoreSimulator cryptex error (`Cryptex/Personalization ... '/../../../..' can be modified by a non-root user`) — it **fails even under sudo** (an OS-generation mismatch, not a permissions problem).
   - Install the right one: `xcodes list`, then e.g. `xcodes install 16.4` (not `--latest`). Or use the App Store, which only offers an OS-compatible build.
   - Registering the iOS simulator runtime needs sudo (`sudo xcodebuild -downloadPlatform iOS`); if it hits a stale mount, restart the daemon first: `sudo launchctl kickstart -k system/com.apple.CoreSimulator.simdiskimaged`.

2. **Node** (runs Appium + this plugin): use **Node LTS (20/22)** via a version manager (e.g. fnm/nvm), NOT Node 24+.
   - Node 24+ removed `SlowBuffer`, which makes the plugin **crash on load**: `buffer-equal-constant-time ... Cannot read properties of undefined (reading 'prototype')` (via jws/jwa).
   - Check: `node -e "console.log(process.version, typeof require('buffer').SlowBuffer)"` → must print `function`.

3. **Appium**: pin **`appium@3`** (this plugin's `peerDependencies.appium` is `^3.0.0`), NOT `appium@latest` (4.x reports "may be incompatible").

4. **PATH**: put your version-manager's node bin **before** `/opt/homebrew/bin`, or a Homebrew node/appium can shadow it (and if that Homebrew node is 24+, you are back to the SlowBuffer crash).

**A verified-working combo:** macOS 15.3.x · Node 22 (fnm) · Appium 3.9.x · Xcode 16.4 (iOS 18.5 sim) · drivers uiautomator2 / flutter / xcuitest · this plugin 12.0.3. Tip: run iOS **simulator** sessions with `appium:isHeadless: true` to skip the Simulator GUI (lighter, and avoids a macOS GUI crash dialog).

---

## 🛠️ Historical issues & fixes (recording a Flutter-driver suite through the dashboard)

Problems hit while getting a **Flutter automation suite** (`automationName=Flutter`) to run against this grid with the dashboard **Builds** page capturing a **named build, a named session, and a video**. Each is listed as Symptom → Cause → Fix. (For host/toolchain crashes — Node `SlowBuffer`, Appium 4, Xcode/macOS mismatch — see the *macOS setup* section above.)

### 1. Flutter-driver session: screen recording returns `405` / `NotYetImplemented`
- **Symptom:** With video recording enabled on a `Flutter` session, the server logs `POST .../appium/start_recording_screen 405` (or `NotYetImplementedError`), and no video is saved.
- **Cause:** `appium-flutter-driver` only proxies native commands (`start`/`stop_recording_screen`) to the underlying UiAutomator2 / XCUITest driver **in `NATIVE_APP` context**. In the default `FLUTTER` context those commands are not implemented (see [appium/appium-flutter-driver#778](https://github.com/appium/appium-flutter-driver/issues/778)). The dashboard called the recording command in whatever context the session was in (FLUTTER).
- **Fix:** `RemoteSession.startVideoRecording` / `stopVideoRecording` now switch to `NATIVE_APP` around the recording call and restore the previous context afterwards — `src/dashboard/sessions/RemoteSession.ts`.

### 2. `POST /session` fails `500 — Unknown argument 'buildId'` once a session has a name
- **Symptom:** Session creation returns 500 **only when a session name is supplied** (e.g. via a `name` capability); the log shows `PrismaClientValidationError: Unknown argument 'buildId'. Did you mean 'build'?`. Unnamed sessions work fine, which makes it look like a database/Prisma-client problem — it is not.
- **Cause:** `DashboardEventManager.onSessionStarted` wrote the session row with a `title` field, but the Prisma `Session` model has no `title` column — the field is `name`. When no name was set the value was `undefined` (Prisma silently drops `undefined`, so it slipped through); once set, the stray `title` broke validation — and Prisma's message misleadingly blamed `buildId` (the first field in the payload), because the unknown field pushed the call onto the *checked* create input, where the scalar FK `buildId` is not a valid argument.
- **Fix:** write `name:` instead of `title:` in the create payload — `src/dashboard/event-manager.ts`. (The Builds page already reads `session.name`.)

### 3. Android emulator recording: `Unable to stop the background screen recording … Timing out`
- **Symptom:** `start_recording_screen` reaches the UiAutomator2 driver (no more 405) but returns 500 after ~20 s; the log shows `Unable to stop the background screen recording: Condition unmet … Timing out`.
- **Cause:** UiAutomator2's `startRecordingScreen` defaults to `forceRestart: true`, which first terminates any existing `screenrecord` process and waits for it to stop. On emulators that terminate/confirm loop times out.
- **Fix:** pass `forceRestart: false` in the recording options — a freshly-created session has nothing to stop — `src/dashboard/sessions/RemoteSession.ts`. (The emulator itself records fine: `adb shell screenrecord …` produces a valid file.)

### Usage note — the app under test must be a debug/profile build
`appium-flutter-driver` attaches to the **Dart VM Service**, which a **release** build does not expose. A release APK fails at session start with *"No … Observatory URL … was found in the device log"*, after which the client retries driver creation several times and gives up. Install a **debug or profile** build (one compiled with `enableFlutterDriverExtension()`); verify with `adb shell dumpsys package <pkg> | grep flags` → the flags must include `DEBUGGABLE`.

---

<h1 align="center">
	<br>
	<img src="assets/DeviceFarm-Logo.jpg" alt="DeviceFarm">
	<br>
	<br>
	<br>
</h1>

[![Build Status](https://dev.azure.com/saikrishna321/ATD/_apis/build/status/AppiumTestDistribution.appium-device-farm?branchName=main)](https://dev.azure.com/saikrishna321/ATD/_build/latest?definitionId=11&branchName=main) [![npm version](https://badge.fury.io/js/appium-device-farm.svg)](https://badge.fury.io/js/appium-device-farm)

Appium Device-farm is a powerful plugin designed specifically to manage and streamline the creation of driver sessions for connected devices, including Android, iOS, and tvOS real devices, emulators, and simulators. This plugin extends the capabilities of Appium, making it easier for developers and testers to automate testing processes across a wide range of device types, ensuring that applications function smoothly in diverse environments.

With Appium Device-farm, teams can:

1. Remotely manage sessions for physical Android, iOS, and tvOS devices, emulators, and simulators, allowing for extensive cross-platform testing without the need for manual device handling.
2. Automate test execution across multiple devices simultaneously, reducing the time and effort required to perform comprehensive application testing.
3. Scale testing efforts to cover a broad array of device and OS combinations, ensuring that apps perform consistently across different hardware and software configurations.
4. Integrate seamlessly with CI/CD pipelines to automate testing as part of continuous integration workflows, catching bugs and issues early in the development cycle.
5. Monitor and manage test sessions through a user-friendly dashboard, providing real-time visibility into ongoing tests and detailed logs for easy debugging and troubleshooting.
6. Record and replay test runs, enabling teams to review test executions, reproduce issues, and ensure thorough testing coverage.

> [!IMPORTANT]
> ## 🚨 Breaking Changes - Version 12.0.0
>
> **Manual device control (remote control / live device streaming) has been removed.**
>
> The manual control experience was built on top of WebDriverAgent for iOS streaming. In practice this
> turned out to be a poor foundation: WDA-driven screenshot streaming is slow, it competes with the
> automation session for the same WDA instance, and it was the root cause of a long tail of issues around
> lag, dropped frames, stalled sessions and flaky device state. Keeping it working across new iOS
> versions needed more time than we can give it right now, so rather than ship something that degrades
> the rest of the grid, we have taken it out.
>
> **What this means for you:**
> - The device streaming / manual interaction view is no longer part of the dashboard.
> - Automation (session creation, device allocation, hub/node, dashboard, logs, video recording) is unaffected.
> - If you depend on manual control, stay on the `11.x` line until an alternative lands.
>
> **We would love help here.** This is open source and we are not closing the door on the feature — we
> simply do not have the bandwidth to own it. If you (or your company) want to build a better
> manual-control implementation — for example a `scrcpy`-style pipeline for Android and a
> non-WDA-blocking approach for iOS — please open an issue or a PR. We are always happy to review and
> merge community contributions. Likewise, if a sponsor wants to fund this work, we are ready to pick
> it back up: see [Open Collective](https://opencollective.com/appium-device-farm).
>
> **Security:** the unmaintained [`ip`](https://github.com/indutny/node-ip) package has been dropped in
> favour of Node's built-in `os.networkInterfaces()`. This clears the SSRF advisory
> ([CVE-2024-29415](https://nvd.nist.gov/vuln/detail/CVE-2024-29415)) that had no upstream patch.

> [!IMPORTANT]
> ## 🚨 Breaking Changes - Version 10.0.0 and Above
> 
> Starting from version 10.0.0, we have introduced several breaking changes:
> - Added authentication module with user and team management
> - Enhanced automation runs with access key authentication
> - Improved device and server management capabilities
> - Database schema changes that may result in loss of existing data

# 🎯 Testimonials

## 🏢 Enterprise Team Experience

<details>
<summary><b>🚀 Revolutionary Change to Testing Processes</b></summary>

One of the biggest challenges we faced in our software development projects was testing the consistency of our applications across different devices and operating systems. Accessing physical devices with various hardware and software combinations was always difficult and costly. However, Appium Device-farm completely solved this issue by making our testing processes both faster and more comprehensive. This has allowed us to effortlessly scale our testing efforts as project demands grow, while still delivering high-quality releases.
</details>

<details>
<summary><b>🌐 Remote Testing on Real Devices</b></summary>

One of its greatest benefits is the ability to remotely test on real devices. Without the need to own physical devices, we can test our applications on devices around the world. This has been especially advantageous for our teams developing cross-platform applications (iOS, Android). Thanks to the wide variety of devices available, we can ensure that our software runs smoothly on every device in the market. Additionally, this feature has drastically reduced the time we spend setting up and maintaining test environments, freeing up resources to focus more on development and innovation.
</details>

<details>
<summary><b>⚡ Accelerating Processes with Automated Test Integrations</b></summary>

Automated test integrations have significantly sped up our processes as well. With Appium Device-farm's automated testing support, we can easily integrate tests into our continuous integration (CI) pipelines. This allows us to run automated tests across a broad range of devices immediately after code changes, reducing the manual testing load and identifying potential issues much earlier. Its seamless integration with our CI/CD workflows has improved our development cycle efficiency, ensuring faster release cycles without compromising quality.
</details>

<details>
<summary><b>📊 Monitoring and Recording Test Runs via the Dashboard</b></summary>

Thanks to Appium Device-farm's dashboard, we were able to monitor our automation test runs in real-time and even record them for later review. The detailed logs provided in the dashboard allowed us to resolve code errors quickly and with minimal effort. These monitoring and debugging capabilities have enabled our team to tackle issues more efficiently and provide rapid solutions.
</details>

<details>
<summary><b>🏠 Perfect Adaptation to Remote Work</b></summary>

Appium Device-farm has seamlessly adapted to our team's remote working setup. Developers and test engineers located in different cities and countries can perform their tests without being limited by device availability. This has not only sped up our workflow but also strengthened collaboration within the team. The ability to share test results and logs in real time has improved communication across the team, allowing for quicker troubleshooting and more efficient collaboration between developers and testers.
</details>

<details>
<summary><b>📈 Comprehensive Test Reporting and Insights</b></summary>

Another key feature that has been invaluable to our team is the detailed reporting and insights provided by Appium Device-farm. We can easily track the performance of our tests, identify potential bottlenecks, and analyze failures with clear, actionable data. This has allowed us to make informed decisions about where to focus our debugging efforts and has greatly improved visibility into the overall health of our applications.
</details>

<details>
<summary><b>✅ More Reliable and Comprehensive Testing Processes</b></summary>

Appium Device-farm has not only optimized our testing processes but also significantly improved the quality of our software. It has enabled our team to perform more reliable, comprehensive, and faster tests, ensuring that our applications are robust against all scenarios before reaching the end-users. With its extensive device coverage, automation capabilities, and user-friendly interface, Appium Device-farm has become an indispensable part of our development and testing workflow.
</details>

<details>
<summary><b>🚀 Simple Set-Up Process and Very Scalable</b></summary>
	
Appium Device Farm was instrumental in our transition from a third-party device farm service to a fully in-house setup. What we initially thought would be a lengthy, challenging process turned out to be remarkably smooth and efficient, taking less than two weeks instead of the expected month.

The setup is surprisingly straightforward — so much so that it almost feels too good to be true. The built-in dashboard provides an excellent interface for tracking and debugging sessions, and the hub/node topology enables easy scalability across multiple PCs, making it perfect for our growing needs.

I highly recommend Appium Device Farm to anyone looking to establish their own automated device farm. It’s a fantastic plugin that truly delivers!

</details>

## 👨‍💻 Developer Perspective (Veera)

<details>
<summary><b>🛠️ Streamlined Testing Experience</b></summary>

- ✨ Appium device farms makes both developer and testers life easy with the capability and features available.

- 🔄 Due to pandemic situations we are unable to test different applications on different devices but with the remote control feature we are able to test everything by keeping all devices connected in one place.

- 🔍 With the help of appium dashboard feature it makes life easy to identify, debug and fix the issues without keeping more effort.
</details>

<details>
<summary><b>⚙️ Improved Configuration and Compatibility Testing</b></summary>

- ⚡ Previously we are using appium start the server and stop the server for each test and it needs to build the configuration files runtime by checking ports available and all… but with the help of device farm able to configure the grid within minutes without facing any issues which reduces the more manual and monitoring effort.

- 🔄 With the help of apps feature we are able perform backward compatibility testing without doing any manual intervention just by passing automation name in the capacity with the help of appium device farm.
</details>

<details>
<summary><b>🤝 Outstanding Support and Future Outlook</b></summary>

The support and resources provided by the Appium device farm team were invaluable in getting things running smoothly. We're incredibly grateful for the dedication and hard work of the Appium device farm team, and we look forward to seeing the platform continue to evolve.
</details>

---
*💫 Join the developers and testers who have transformed their testing processes with Appium Device-farm!*

## Documentation

The [Documentation](https://devicefarm.org/) is hosted separately at
[Device Farm](https://devicefarm.org/)

## 🍎 tvOS Support

Appium Device-farm now supports Apple TV (tvOS) devices for comprehensive testing across Apple's ecosystem. To set up tvOS testing:

### Prerequisites for tvOS Testing

1. **Apple TV Device**: A physical Apple TV device with developer mode enabled
2. **Mac with Xcode**: Required for signing the WebDriverAgent
3. **Apple Developer Account**: For creating provisioning profiles
4. **iOS Resigner App**: Download from [iOS Resigner GitHub](https://github.com/DanTheMan827/ios-app-signer/releases)

### Setting up tvOS WebDriverAgent

1. **Download WDA**: Get the WDA.ipa file from the [Appium Device Farm repository](https://github.com/AppiumTestDistribution/appium-device-farm/raw/main/WDA.ipa)

2. **Create Provisioning Profile**: 
   - Open Xcode and create a new project
   - Ensure tvOS is selected as a supported platform
   - Generate a provisioning profile that includes tvOS support

3. **Resign WDA for tvOS**:
   - Use the iOS Resigner app to resign the WDA.ipa
   - **Important**: Save the output file as `wda-resign_tvos.ipa`
   - Upload the resigned file to the device farm dashboard

4. **Automatic Detection**: The device farm automatically detects and uses the appropriate WDA file:
   - iOS devices (iPhone, iPad) → `wda-resign.ipa`
   - tvOS devices (Apple TV) → `wda-resign_tvos.ipa`

For detailed step-by-step instructions, see the [iOS Signing Documentation](https://devicefarm.org/ios-signing/).

### tvOS Capabilities

When creating sessions for tvOS devices, use the following capability:

```json
{
  "appium:platformName": "tvOS",
  "appium:platformVersion": "16.1.1"
}
```

The device farm will automatically allocate tvOS devices and use the appropriate WebDriverAgent based on the platform specification.

## Contributing & Development

Clone this project from GitHub and run:

```bash
npm install
```

Build the project:

```bash
npm run build
```

To run unit/functional tests:

```bash
npm test # unit
npm run integration-android # Android integration tests
npm run integration-ios # iOS integration tests
```

To build docs locally:

```bash
npm install
npm run build
npm run install-docs-deps
npm run build:docs
```

Navigate to site directory and open index.html to view the site locally.

## License

This project is fully open source and licensed under the [Apache License 2.0](LICENSE).

Contributions are welcome! Please see the [LICENSE](LICENSE) file for details.

### Devices Page

![alt text](assets/image.png)

### Builds Page

![alt text](assets/image-1.png)

### Session Info Page

![alt text](assets/image-5.png)

### Apps Page

![alt text](assets/image-2.png)

### Stats Page

![alt text](assets/image-3.png)

## Run on the TestMu AI Mobile Device Cloud

<a href="https://www.testmuai.com"><img src="assets/testmu-ai-logo.png" alt="TestMu AI" width="300"></a>

Need more devices than you have on your desk? [TestMu AI](https://www.testmuai.com) (formerly LambdaTest) offers a mobile device cloud with thousands of real Android and iOS devices, so you can run your Appium tests at scale without maintaining a device lab. Appium Device Farm plugs straight into it: point the plugin at the TestMu AI hub (see [`serverConfig/lt-config.json`](serverConfig/lt-config.json)) and your sessions are allocated to cloud devices just like local ones.

## Thanks to contributors 💙

<a href="https://github.com/AppiumTestDistribution/appium-device-farm/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=AppiumTestDistribution/appium-device-farm" />
</a>
