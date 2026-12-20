// Puts the hub's firmware on a board over Web Serial, with esptool-js (esptool.js, copied in by .github/workflows/site.yml).
// firmware/latest.json lists the latest release's files for flashing a board, named as esp32-hub.yml names them.
import { ESPLoader, Transport } from './esptool.js';

const $ = (id) => document.getElementById(id);
const board = () => document.querySelector('input[name=board]:checked')?.value;
const boardName = (id) => document.querySelector(`input[value="${id}"]`)?.parentElement.textContent.trim() ?? id;
const rev = (r) => `v${Math.floor(r / 100)}.${r % 100}`;

let latest = { version: null, files: [] };
let chosen = null;
let transport = null;
let loader = null;
let revision = 0;

function status(text, error = false) {
  $('status').textContent = text;
  $('status').className = error ? 'error' : '';
}

function waiting() {
  if (!('serial' in navigator)) {
    $('connect').disabled = true;
    return status('This needs Chrome or Edge, on a computer.', true);
  }
  if (chosen) return status(`It will install ${chosen.name}.`);
  status(
    latest.version
      ? `It will install BrewHooker ${latest.version}.`
      : "There's no release with this firmware yet: you can install a file you've downloaded.",
  );
}

async function disconnect() {
  try {
    await transport?.disconnect();
  } catch {}
  transport = loader = null;
  $('install').disabled = true;
}

// Checked as esptool would: the bootloader's header says the chip and its revisions, and the app says its board.
function wrongFile(data) {
  if (data[0] !== 0xe9 || (data[12] | (data[13] << 8)) !== 18) {
    return "That isn't a full image for an ESP32-P4: use the file ending in -full.bin.";
  }
  const min = data[15] | (data[16] << 8);
  const max = data[17] | (data[18] << 8);
  if (revision < min || revision > max) {
    return `That file is for chip revision ${rev(min)} to ${rev(max)}, and this board's is ${rev(revision)}.`;
  }
  const text = new TextDecoder('latin1').decode(data);
  const at = text.indexOf('\u0001RHBOARD=') + 9;
  if (at < 9) return "That isn't BrewHooker's firmware.";
  const id = text.slice(at, text.indexOf('\u0001', at));
  if (id !== board()) return `That file is for the ${boardName(id)}.`;
  return null;
}

$('connect').onclick = async () => {
  if (!board()) return status('Pick your board first.', true);
  let port;
  try {
    port = await navigator.serial.requestPort();
  } catch {
    return;
  }
  await disconnect();
  status('Connecting…');
  try {
    transport = new Transport(port);
    loader = new ESPLoader({ transport, baudrate: 921600, terminal: { clean() {}, write() {}, writeLine() {} } });
    await loader.main();
    if (loader.chip.CHIP_NAME !== 'ESP32-P4') throw new Error(`that's an ${loader.chip.CHIP_NAME}, not an ESP32-P4`);
    revision = await loader.chip.getChipRevision(loader);
    status(`Connected to its ESP32-P4 (chip revision ${rev(revision)}).`);
    $('install').disabled = false;
  } catch (e) {
    await disconnect();
    status(`Couldn't connect: ${e.message}. Check the cable and the port, and that nothing else has the port open.`, true);
  }
};

async function download() {
  const name = latest.files.find((f) => f.endsWith(`-${board()}-p4rev${Math.floor(revision / 100)}-full.bin`));
  if (!name) throw new Error(`There's no firmware for this board with chip revision ${rev(revision)}.`);
  status('Downloading the firmware…');
  const res = await fetch(`firmware/${name}`);
  if (!res.ok) throw new Error(`The download failed (${res.status}).`);
  return new Uint8Array(await res.arrayBuffer());
}

$('install').onclick = async () => {
  $('install').disabled = $('connect').disabled = true;
  let data;
  try {
    data = chosen ? chosen.data : await download();
    const wrong = wrongFile(data);
    if (wrong) throw new Error(wrong);
  } catch (e) {
    $('install').disabled = $('connect').disabled = false;
    return status(e.message, true);
  }
  status('Installing: keep it plugged in. It takes a couple of minutes.');
  $('progress').hidden = false;
  try {
    await loader.writeFlash({
      fileArray: [{ data, address: 0x2000 }],
      flashMode: 'keep',
      flashFreq: 'keep',
      flashSize: 'keep',
      eraseAll: false,
      compress: true,
      reportProgress: (_file, written, total) => ($('progress').value = written / total),
    });
    await loader.after('hard_reset');
    status("Done. It's starting BrewHooker now.");
  } catch (e) {
    status(`It stopped: ${e.message}. Nothing's harmed: press Connect and install again.`, true);
  } finally {
    await disconnect();
    $('connect').disabled = false;
    $('progress').hidden = true;
  }
};

$('file').onchange = async () => {
  const f = $('file').files[0];
  chosen = f ? { name: f.name, data: new Uint8Array(await f.arrayBuffer()) } : null;
  if (!loader) waiting();
  else if (chosen) status(`It will install ${chosen.name}.`);
};

fetch('firmware/latest.json')
  .then((r) => (r.ok ? r.json() : latest))
  .then((j) => (latest = j))
  .catch(() => {})
  .finally(waiting);
