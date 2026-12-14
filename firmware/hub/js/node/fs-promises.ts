/** node:fs/promises on the ESP32: fs.ts's calls, as promises. */
import { promises } from './fs.js';

export const {
  open,
  stat,
  lstat,
  readdir,
  readFile,
  writeFile,
  appendFile,
  mkdir,
  rm,
  unlink,
  rmdir,
  rename,
  copyFile,
  access,
  realpath,
  mkdtemp,
  statfs,
} = promises;
export default promises;
