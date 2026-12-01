// SPDX-License-Identifier: GPL-3.0-only
// Lumen OS preset backup and restore — Copyright (c) 2026 28spawn.
// Talks to the stock 1.2 preset service over USB-MIDI SysEx (the pedal's normal mode). Interoperability facts only;
// no vendor code. Backup reads only. Restore writes only the slots the user chose and reads each one back.
export const SLOTS = 64;
export const MAX_BLOB = 1024;
const CHUNK = 128;
const FLAG_SAVE = 0x02;              // upload flag bit 1: write to flash (bit 0, "load now", is left off)
const FORMAT = 'lumen-nanocore-presets';
const STATUS = { 1: 'bad request', 2: 'no upload session', 3: 'out of range', 4: 'storage error',
  5: 'checksum mismatch', 6: 'pedal not ready', 126: 'not supported by this firmware' };
const require = (ok, message) => { if (!ok) throw new Error(message); };
const equal = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

export function pack7(data) {
  const out = [];
  for (let i = 0; i < data.length; i += 7) {
    const chunk = data.slice(i, i + 7);
    out.push(chunk.reduce((m, b, j) => m | ((b >> 7) << j), 0), ...Array.from(chunk, b => b & 0x7f));
  }
  return out;
}
export function unpack7(data) {
  const out = [];
  for (let i = 0; i < data.length; i += 8)
    for (let j = 1; j < 8 && i + j < data.length; j++) out.push(data[i + j] | (((data[i] >> (j - 1)) & 1) << 7));
  return Uint8Array.from(out);
}
export function buildFrame(op, payload, seq) {
  const inner = [2, seq & 255, seq >> 8, op, 0, payload.length & 255, payload.length >> 8, ...payload];
  return Uint8Array.from([0xf0, 0x7d, 0x4e, 0x43, 0x70, ...pack7(inner), 0xf7]);
}
// Reply: F0 7D 4E 43 71 <packed {2, u16, u16, status, u16 len, payload}> F7; null for anything else.
export function parseReply(message) {
  if (message.length < 7 || message[0] !== 0xf0 || message[1] !== 0x7d || message[2] !== 0x4e ||
      message[3] !== 0x43 || message[4] !== 0x71 || message[message.length - 1] !== 0xf7) return null;
  const d = unpack7(message.slice(5, -1));
  if (d.length < 8 || d[0] !== 2) return null;
  const words = [d[1] | d[2] << 8, d[3] | d[4] << 8], length = d[6] | d[7] << 8;
  if (length > d.length - 8) return null;
  return { words, status: d[5], payload: d.slice(8, 8 + length) };
}
export function crc32(data) {
  let c = 0xffffffff;
  for (const b of data) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
  return (c ^ 0xffffffff) >>> 0;
}

// One request at a time. `send` takes the frame bytes; feed every incoming MIDI message to receive().
export class PresetLink {
  constructor(send, { timeoutMs = 4000 } = {}) { this.send = send; this.timeoutMs = timeoutMs; this.seq = 0; this.wait = null; }
  receive(message) {
    const r = parseReply(message);
    if (r && this.wait && r.words.includes(this.wait.seq)) { const w = this.wait; this.wait = null; w.done(r); }
  }
  async request(op, payload = []) {
    require(!this.wait, 'A request is already running');
    const seq = this.seq = (this.seq % 0xfff0) + 0x100;     // never equal to an opcode, so replies match by seq
    let timer;
    const reply = new Promise((done, fail) => {
      this.wait = { seq, done };
      timer = setTimeout(() => { this.wait = null; fail(new Error('The pedal did not answer. Close ToneCommand and other MIDI apps, reconnect USB and try again.')); }, this.timeoutMs);
    });
    try {
      this.send(buildFrame(op, payload, seq));
      const r = await reply;
      require(r.status === 0, `Pedal refused the request: ${STATUS[r.status] || 'status ' + r.status}`);
      return r.payload;
    } finally { clearTimeout(timer); this.wait = null; }
  }
  async list() {
    const out = [];
    while (out.length < SLOTS) {
      const d = await this.request(0x40, [out.length, Math.min(4, SLOTS - out.length)]);
      const count = d[1];
      require(count > 0 && d.length >= 2 + count * 10, 'Unexpected preset list reply');
      for (let i = 0; i < count; i++) {
        const r = d.slice(2 + i * 10, 12 + i * 10);
        require(r[0] === out.length, 'Preset list out of order');
        out.push({ slot: r[0], occupied: r[1] !== 0, name: String.fromCharCode(...r.slice(2).filter(c => c >= 32 && c < 127)).trim() });
      }
    }
    return out;
  }
  async read(slot) {
    const d = await this.request(0x48, [slot]);
    const length = d[1] | d[2] << 8;
    require(d.length >= 3 && d[0] === slot && length >= 1 && length <= MAX_BLOB && d.length >= 3 + length, `Unexpected reply for preset ${slot + 1}`);
    return d.slice(3, 3 + length);
  }
  async write(slot, blob) {
    await this.request(0x45);                                        // drop any half-finished upload
    const n = blob.length;
    await this.request(0x42, [slot, FLAG_SAVE, n & 255, n >> 8]);
    for (let at = 0; at < n; at += CHUNK) {
      const part = blob.slice(at, at + CHUNK);
      const d = await this.request(0x43, [at & 255, at >> 8, ...part]);
      require((d[2] | d[3] << 8) === at + part.length, `Preset ${slot + 1}: upload not acknowledged`);
    }
    const c = crc32(blob);
    await this.request(0x44, [n & 255, n >> 8, c & 255, c >>> 8 & 255, c >>> 16 & 255, c >>> 24]);
  }
}

// Read every saved slot twice; a backup is only produced if both reads agree.
export async function backupPresets(link, progress = () => {}) {
  const list = await link.list(), slots = [];
  for (const entry of list) {
    progress(entry.slot, SLOTS);
    if (!entry.occupied) continue;
    const a = await link.read(entry.slot), b = await link.read(entry.slot);
    require(equal(a, b), `Preset ${entry.slot + 1} changed while reading; do not touch the pedal and try again`);
    slots.push({ slot: entry.slot, name: entry.name, data: btoa(String.fromCharCode(...a)), crc32: crc32(a) });
  }
  return { format: FORMAT, version: 1, created: new Date().toISOString(), slots };
}
export function parseBackup(text) {
  let file;
  try { file = JSON.parse(text); } catch { throw new Error('This is not a Lumen preset backup file.'); }
  require(file?.format === FORMAT && file.version === 1 && Array.isArray(file.slots) && file.slots.length > 0, 'This is not a Lumen preset backup file.');
  const seen = new Set();
  return file.slots.map(s => {
    require(Number.isInteger(s?.slot) && s.slot >= 0 && s.slot < SLOTS && !seen.has(s.slot), 'Backup file has an invalid slot.');
    seen.add(s.slot);
    let blob;
    try { blob = Uint8Array.from(atob(s.data), c => c.charCodeAt(0)); } catch { throw new Error('Backup file is damaged.'); }
    require(blob.length >= 1 && blob.length <= MAX_BLOB && crc32(blob) === s.crc32, `Backup file is damaged (preset ${s.slot + 1}).`);
    return { slot: s.slot, name: String(s.name || '').slice(0, 16), blob };
  });
}
// A record of the preset's {tag, length, data} list; tag 1 = format version, 2 = name, 3 = chain order.
function field(blob, tag) {
  for (let i = 0; i + 2 <= blob.length; i += 2 + blob[i + 1]) if (blob[i] === tag) return blob.slice(i + 2, i + 2 + blob[i + 1]);
  return new Uint8Array();
}
// The pedal stores a current-format preset byte for byte. An older-format one (e.g. never re-saved since an earlier
// firmware) is converted on upload: then the name and chain order must still match.
export function storedAs(sent, stored) {
  if (equal(sent, stored)) return 'exact';
  if (field(sent, 1)[0] < field(stored, 1)[0] && equal(field(sent, 2), field(stored, 2)) && equal(field(sent, 3), field(stored, 3))) return 'converted';
  return null;
}
// Write the chosen presets, each verified by reading it back. Slots not in `chosen` are never touched.
export async function restorePresets(link, chosen, progress = () => {}) {
  let done = 0, converted = 0;
  for (const p of chosen) {
    progress(done, chosen.length, p.slot);
    try {
      await link.write(p.slot, p.blob);
      const how = storedAs(p.blob, await link.read(p.slot));
      require(how, `Preset ${p.slot + 1} reads back differently after saving.`);
      if (how === 'converted') converted++;
    } catch (e) { throw new Error(`${e.message} (${done} of ${chosen.length} presets restored before stopping)`); }
    done++;
  }
  return { done, converted };
}
