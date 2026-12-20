/** node:os for the hub on the ESP32: the board, its memory and its network interfaces. */

export const EOL = '\n';

export function hostname(): string {
  return __node.hostname();
}

export function networkInterfaces(): Record<
  string,
  { address: string; netmask: string; family: 'IPv4' | 'IPv6'; mac: string; internal: boolean; cidr: string | null }[]
> {
  const out: ReturnType<typeof networkInterfaces> = {};
  for (const [name, list] of Object.entries(__node.interfaces())) out[name] = list.map((a) => ({ ...a, cidr: null }));
  return out;
}

export const platform = (): string => process.platform;
export const arch = (): string => process.arch;
export const type = (): string => 'ESP-IDF';
export const release = (): string => __node.board().idf;
export const tmpdir = (): string => '/sd/tmp';
export const homedir = (): string => '/sd';
export const uptime = (): number => Math.floor(__rh.now() / 1000);
export const loadavg = (): number[] => [0, 0, 0];
export const totalmem = (): number => __rh.memory().psramTotal;
export const freemem = (): number => __rh.memory().psramFree;
export const endianness = (): string => 'LE';

export function cpus(): { model: string; speed: number; times: Record<string, number> }[] {
  const b = __node.board();
  const model = `${b.chip.toUpperCase()} rev ${Math.floor(b.revision / 100)}.${b.revision % 100}`;
  return Array.from({ length: b.cores }, () => ({ model, speed: b.mhz, times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } }));
}

export default {
  EOL,
  hostname,
  networkInterfaces,
  platform,
  arch,
  type,
  release,
  tmpdir,
  homedir,
  uptime,
  loadavg,
  totalmem,
  freemem,
  endianness,
  cpus,
};
