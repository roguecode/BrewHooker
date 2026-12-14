/**
 * Screen pictures on the ESP32, in place of src/server/screen/raster.ts and assets-files.ts (resvg as WebAssembly).
 * Not done yet.
 */
import type { ScreenFormat } from '@rapthooker/shared';
import type { ScreenAssets } from '../../../../src/server/screen/assets.js';

export const CONTENT_TYPES: Record<ScreenFormat, string> = { png: 'image/png', jpg: 'image/jpeg', bmp: 'image/bmp' };

export async function rasterize(): Promise<never> {
  throw new Error("Screen pictures aren't ready on the ESP32 hub yet");
}

export function loadScreenAssets(): ScreenAssets {
  return { wasm: new Uint8Array(0), fonts: [] };
}

export interface FirmwareFile {
  name: string;
  data: Uint8Array;
}

/** Firmware for screens: none on the board yet. */
export function loadFirmwareFiles(): FirmwareFile[] {
  return [];
}
