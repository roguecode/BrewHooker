/**
 * Copying backups to a USB stick, in place of src/server/backup/usb.ts on the ESP32: a stick labelled RAPTHOOKER on the
 * board's OTG port is mounted at /usb while it's plugged in (main/usb_drive.c), as systemd mounts it on a Pi.
 */
export const USB_DIR = '/usb';
export const USB_LABEL = 'RAPTHOOKER';

export type UsbCheck = (dir: string) => Promise<boolean>;

export const usbMounted: UsbCheck = async (dir) => dir === USB_DIR && __usb.mounted();

/** As on a Pi. */
export function usbErrorText(err: unknown): string {
  const code = (err as { code?: string }).code;
  switch (code) {
    case 'EACCES':
    case 'EPERM':
      return "RaptHooker isn't allowed to write to the USB stick. Format it as FAT32 or exFAT (see the backups guide).";
    case 'EROFS':
      return 'The USB stick is read-only (check its lock switch, or it may be failing).';
    case 'ENOSPC':
      return 'The USB stick is full.';
    case 'EIO':
      return 'The USB stick had a read/write error: it may have been pulled out or be failing.';
    default:
      return `Copying to the USB stick failed: ${(err as Error).message}`;
  }
}
