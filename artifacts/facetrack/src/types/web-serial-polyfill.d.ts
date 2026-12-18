/**
 * Ambient typings for Google's official web-serial-polyfill (npm 1.0.15).
 *
 * The package ships its own d.ts, but it triple-slash-references the
 * `@types/w3c-web-serial` and `@types/w3c-web-usb` packages. Installing those
 * would drag two new global type universes into this project and collide with
 * the minimal Web Serial typings we already maintain in
 * `lib/arduino/serial.ts` (duplicate `Navigator.serial`, `SerialPort`, …).
 *
 * This ambient module declaration shadows the package typings with exactly
 * the surface the Arduino Lab uses, mirroring the real dist/serial.d.ts shape:
 *
 *   export class SerialPort  — a Web Serial SerialPort backed by one WebUSB
 *                              USBDevice (CDC-ACM control + transfer interfaces)
 *   export class Serial      — "implementation of the global navigator.serial
 *                              object": requestPort() + getPorts()
 *   export const serial      — the singleton Serial instance
 *
 * Verified against dist/serial.js 1.0.15:
 *   - requestPort maps { usbVendorId, usbProductId } filters onto WebUSB
 *     filters and always adds classCode 2 (CDC control) — non-CDC devices
 *     (CH340 clones, CP210x, FTDI) can never match, by design.
 *   - With no filters it falls back to a classCode-only filter; we always
 *     pass explicit Arduino VID/PID filters from platform.ts.
 *   - getPorts() maps to navigator.usb.getDevices() (previously granted).
 *   - setSignals() sends CDC SET_CONTROL_LINE_STATE (DTR/RTS) and
 *     SEND_BREAK — enough for the STK500 DTR auto-reset sequence.
 *   - getInfo() returns { usbVendorId, usbProductId }.
 *   - There is no EventTarget and no connect/disconnect event emission —
 *     the platform layer compensates (see lib/arduino/platform.ts).
 */
declare module "web-serial-polyfill" {
  export interface PolyfillRequestOptions {
    filters?: Array<{
      usbVendorId?: number;
      usbProductId?: number;
    }>;
  }

  export interface PolyfillPortInfo {
    usbVendorId?: number;
    usbProductId?: number;
  }

  export interface PolyfillOpenOptions {
    baudRate: number;
    dataBits?: 7 | 8;
    stopBits?: 1 | 2;
    parity?: "none" | "even" | "odd";
    bufferSize?: number;
    flowControl?: "none" | "hardware";
  }

  export interface PolyfillSignals {
    dataTerminalReady?: boolean;
    requestToSend?: boolean;
    break?: boolean;
  }

  export class SerialPort {
    constructor(
      device: unknown,
      options?: {
        protocol?: number;
        usbControlInterfaceClass?: number;
        usbTransferInterfaceClass?: number;
      },
    );
    readonly readable: ReadableStream<Uint8Array> | null;
    readonly writable: WritableStream<Uint8Array> | null;
    open(options: PolyfillOpenOptions): Promise<void>;
    close(): Promise<void>;
    forget(): Promise<void>;
    getInfo(): PolyfillPortInfo;
    reconfigure(options: PolyfillOpenOptions): Promise<void>;
    setSignals(signals: PolyfillSignals): Promise<void>;
  }

  export class Serial {
    requestPort(options?: PolyfillRequestOptions): Promise<SerialPort>;
    getPorts(): Promise<SerialPort[]>;
  }

  export const serial: Serial;
}
