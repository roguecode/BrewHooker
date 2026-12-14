/**
 * Copying backups to a USB drive, in place of src/server/backup/usb.ts on the ESP32. Not done yet: no drive is ever
 * there.
 */
export const USB_DIR = '/usb';
export const USB_LABEL = 'RAPTHOOKER';

export type UsbCheck = (dir: string) => Promise<boolean>;

export const usbMounted: UsbCheck = async () => false;

export function usbErrorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
