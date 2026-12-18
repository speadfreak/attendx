/**
 * AttendX Arduino Lab — serial backend selection.
 *
 * The lab can talk to the Uno over two backends, and the rest of the app
 * (monitor, terminal, flasher, ingestion) does not need to know which one is
 * live — `lib/arduino/serial.ts` routes through this module:
 *
 *   1. NATIVE WEB SERIAL — `navigator.serial`, desktop Chromium only
 *      (Windows/macOS/Linux/ChromeOS). Unchanged behaviour: the picker stays
 *      unfiltered so every bridge chip (CP210x/FTDI/PL2303/ESP32/Pico) shows.
 *
 *   2. WEBUSB POLYFILL — Google's official `web-serial-polyfill`, which
 *      implements the Web Serial surface on top of WebUSB for USB CDC-ACM
 *      devices. Android Chrome has no navigator.serial (Web Serial is
 *      desktop-only today), but it HAS WebUSB — and a genuine Uno's onboard
 *      ATmega16U2 speaks CDC-ACM natively, so Android + USB-OTG is a
 *      supported, not hacky, path. WebUSB requestDevice() requires explicit
 *      vendor/product filters and a direct user gesture, and it can only
 *      claim devices the OS has not claimed — the polyfill filters on
 *      classCode 2 (CDC control) internally, so CH340/CP210x/FTDI adapters
 *      are structurally impossible here, not just unlisted.
 *
 * Backend selection rule: on Android always take the polyfill (deterministic
 * and testable — avoids Chrome's nascent, phone-excluding Web Serial
 * rollout); elsewhere prefer native when present, then polyfill, else none.
 *
 * Android caveats handled here and surfaced in the page:
 *   - requestPort() must run inside the tap's transient user activation —
 *     the Connect button calls it before anything else can stall the gesture.
 *   - WebUSB grants do not survive every unplug/replug — the user may need to
 *     re-grant the permission popup (normal Android USB host behaviour).
 *   - The polyfill emits no navigator.serial connect/disconnect events — the
 *     reset-cycle detector is fed from the monitor's fatal read errors
 *     instead (see ArduinoPage handlePortFatal).
 */

import { serial as webUsbSerial } from "web-serial-polyfill";
import type { SerialPort } from "./serial";

// ─────────────────────────────────────────────────────────────────────────────
// Arduino USB identity (matches chrome://device-log: vendor=9025/0x2341
// "Arduino", product=67/0x0043 genuine Uno R3)
// ─────────────────────────────────────────────────────────────────────────────

export const ARDUINO_USB_VENDOR_ID = 0x2341;
export const ARDUINO_UNO_R3_PRODUCT_ID = 0x0043;

/**
 * Filters for the WebUSB chooser on the polyfill path. WebUSB requestDevice()
 * refuses to run without filters, and Web Serial-style { usbVendorId,
 * usbProductId } objects are what the polyfill maps onto its WebUSB filters.
 * The exact Uno R3 pair leads; the rest are genuine-Arduino CDC boards that
 * the polyfill can also drive (Mega 2560 0x0042, 8U2-era Uno 0x0001), plus a
 * vendor-wide Arduino net so future 16U2/32U2 boards still appear. Clone
 * bridge chips (CH340 1a86, CP210x 10c4, FTDI 0403…) are deliberately NOT
 * listed — the polyfill's classCode-2 filter cannot drive them anyway.
 */
export const POLYFILL_REQUEST_FILTERS: ReadonlyArray<{ usbVendorId?: number; usbProductId?: number }> = [
  { usbVendorId: ARDUINO_USB_VENDOR_ID, usbProductId: ARDUINO_UNO_R3_PRODUCT_ID },
  { usbVendorId: ARDUINO_USB_VENDOR_ID, usbProductId: 0x0042 },
  { usbVendorId: ARDUINO_USB_VENDOR_ID, usbProductId: 0x0001 },
  { usbVendorId: ARDUINO_USB_VENDOR_ID },
  { usbVendorId: 0x2a03 },
];

// ─────────────────────────────────────────────────────────────────────────────
// Environment detection
// ─────────────────────────────────────────────────────────────────────────────

export type SerialPlatform = "android" | "ios" | "other";
export type SerialBrowser = "chrome" | "edge" | "opera" | "firefox" | "samsung" | "unknown";
export type SerialBackend = "native" | "polyfill" | "none";

export interface SerialEnvironment {
  platform: SerialPlatform;
  /** Browser family, meaningful on Android where WebUSB support varies. */
  browser: SerialBrowser;
  /** Web Serial/WebUSB both require a secure context (HTTPS or localhost). */
  secureContext: boolean;
  /** navigator.serial exists (desktop Chromium native path). */
  nativeSerial: boolean;
  /** navigator.usb exists (WebUSB — the polyfill's foundation). */
  webUsb: boolean;
  /** The backend the lab will actually use. */
  backend: SerialBackend;
  /** Chromium-family browser that actually ships WebUSB on this platform. */
  browserOk: boolean;
  /** backend !== "none" && browserOk — drives Connect-button enablement. */
  canUseSerial: boolean;
  /** Plain-language explanation for the UI when serial is unusable. */
  unsupportedReason: string | null;
}

/** Minimal WebUSB surface we need for detection — no global type pollution. */
interface UsbNavigator {
  usb?: {
    requestDevice(options: {
      filters: Array<{ classCode?: number; vendorId?: number; productId?: number }>;
    }): Promise<unknown>;
    getDevices(): Promise<unknown[]>;
  };
}

export function detectSerialPlatform(): SerialPlatform {
  if (typeof navigator === "undefined") return "other";
  const ua = navigator.userAgent;
  const uadPlatform = (navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform;
  if (/android/i.test(ua) || /android/i.test(uadPlatform ?? "")) return "android";
  if (/iphone|ipad|ipod/i.test(ua)) return "ios";
  return "other";
}

/**
 * UA-string browser sniffing. Order matters: Samsung Internet and Edge on
 * Android both embed "Chrome/" in their UA, so the distinctive tokens must be
 * tested first. On Android: Chrome/Edge/Opera are Chromium and ship WebUSB;
 * Firefox and Samsung Internet do not support WebUSB reliably.
 */
export function detectAndroidBrowser(): SerialBrowser {
  const ua = navigator.userAgent;
  if (/firefox|fxios/i.test(ua)) return "firefox";
  if (/samsungbrowser/i.test(ua)) return "samsung";
  if (/edg(e|a|ios)\//i.test(ua)) return "edge";
  if (/\bopr\/|opera/i.test(ua)) return "opera";
  if (/chrome|crios|chromium/i.test(ua)) return "chrome";
  return "unknown";
}

const CHROMIUM_ANDROID_BROWSERS: ReadonlySet<SerialBrowser> = new Set(["chrome", "edge", "opera"]);

export function detectSerialEnvironment(): SerialEnvironment {
  const platform = detectSerialPlatform();
  const browser = platform === "android" ? detectAndroidBrowser() : "chrome";
  const secureContext = typeof window !== "undefined" && window.isSecureContext === true;
  const nav = typeof navigator === "undefined" ? undefined : navigator;
  const nativeSerial = !!nav?.serial;
  const webUsb = !!((nav as UsbNavigator | undefined)?.usb);

  let backend: SerialBackend;
  if (platform === "android") {
    // Per the Android/OTG contract: Android always rides the WebUSB polyfill,
    // even in the rare Chrome build where navigator.serial exists.
    backend = webUsb ? "polyfill" : "none";
  } else if (nativeSerial) {
    backend = "native";
  } else if (webUsb) {
    backend = "polyfill";
  } else {
    backend = "none";
  }

  const browserOk = platform !== "android" || CHROMIUM_ANDROID_BROWSERS.has(browser);

  let unsupportedReason: string | null = null;
  if (!secureContext) {
    unsupportedReason =
      "Web Serial and WebUSB both require a secure context — open this page over HTTPS (the Vercel deployment) or on localhost.";
  } else if (backend === "none") {
    if (platform === "android" && !browserOk) {
      unsupportedReason = `This Android browser (${browser}) does not support WebUSB reliably — open the page in Chrome for Android.`;
    } else if (platform === "ios") {
      unsupportedReason =
        "iPhone/iPad Safari has neither Web Serial nor WebUSB — drive the board from the Remote Serial Bridge, or from Chrome on Android over OTG.";
    } else {
      unsupportedReason =
        "This browser has neither Web Serial nor WebUSB — use Chrome/Edge on desktop or Chrome on Android over OTG, or the Remote Serial Bridge.";
    }
  }

  return {
    platform,
    browser,
    secureContext,
    nativeSerial,
    webUsb,
    backend,
    browserOk,
    canUseSerial: backend !== "none" && browserOk,
    unsupportedReason,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Backend-agnostic port access (called by lib/arduino/serial.ts)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Open the port chooser on whichever backend is live.
 *
 * IMPORTANT for Android: this must be reached inside the Connect button's
 * tap handler before awaiting anything slow — WebUSB requestDevice() runs
 * only within a transient user activation, otherwise Android silently
 * refuses the permission prompt.
 *
 * Native path (unchanged): NO vendor filter — the desktop picker lists every
 * serial device and the board is identified after the grant. Polyfill path:
 * explicit Arduino VID/PID filters, as WebUSB requires them and the CDC-ACM
 * classCode filter cannot honour an open-ended picker.
 */
export async function requestPortViaBackend(): Promise<SerialPort> {
  const env = detectSerialEnvironment();
  if (env.backend === "native" && navigator.serial) {
    return navigator.serial.requestPort({});
  }
  if (env.backend === "polyfill") {
    const port = await webUsbSerial.requestPort({ filters: [...POLYFILL_REQUEST_FILTERS] });
    // The polyfill port structurally matches our SerialPort except it is not
    // an EventTarget (nothing in the lab listens on port objects) and has no
    // getSignals() (declared optional in serial.ts, never called).
    return port as unknown as SerialPort;
  }
  throw new Error(env.unsupportedReason ?? "No serial backend is available in this browser.");
}

/**
 * Ports this origin already has access to — powers the one-click Quick
 * reconnect chips on BOTH paths. On the polyfill this maps to
 * navigator.usb.getDevices(): WebUSB grants made via the chooser, which may
 * be re-prompted after unplug/replug (normal Android USB host behaviour).
 */
export async function listPortsViaBackend(): Promise<SerialPort[]> {
  const env = detectSerialEnvironment();
  if (env.backend === "native" && navigator.serial) {
    try {
      return await navigator.serial.getPorts();
    } catch {
      return [];
    }
  }
  if (env.backend === "polyfill") {
    try {
      const ports = await webUsbSerial.getPorts();
      return ports as unknown as SerialPort[];
    } catch {
      return [];
    }
  }
  return [];
}

/** Label for the "Serial backend" row in panel 01 — documents the live path. */
export function describeBackend(env: SerialEnvironment): string {
  if (env.backend === "native") return "native Web Serial (navigator.serial)";
  if (env.backend === "polyfill") {
    return env.platform === "android"
      ? "WebUSB polyfill · Android OTG (web-serial-polyfill)"
      : "WebUSB polyfill (web-serial-polyfill)";
  }
  return "unavailable";
}
