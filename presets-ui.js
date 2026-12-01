// SPDX-License-Identifier: GPL-3.0-only
// Lumen OS preset backup and restore, page wiring — Copyright (c) 2026 28spawn.
import { PresetLink, backupPresets, parseBackup, restorePresets } from './presets.js';

const $ = id => document.getElementById(id);
let busy = false, loaded = [], url;
const say = text => { $('presetStatus').textContent = text; };

async function withPedal(fn) {
  if (!navigator.requestMIDIAccess || !isSecureContext) throw new Error('Use desktop Chrome or Edge.');
  const midi = await navigator.requestMIDIAccess({ sysex: true });
  const pick = map => [...map.values()].filter(p => /nanocore/i.test(p.name));
  const ins = pick(midi.inputs), outs = pick(midi.outputs);
  if (ins.length !== 1 || outs.length !== 1)
    throw new Error('Connect exactly one NanoCore, on its normal screen (not update mode), and allow MIDI access.');
  const [input] = ins, [output] = outs;
  const link = new PresetLink(bytes => output.send(bytes));
  await input.open(); await output.open();
  input.onmidimessage = e => link.receive(e.data);
  try { return await fn(link); } finally { input.onmidimessage = null; await input.close(); await output.close(); }
}
async function run(fn) {
  if (busy) return;
  busy = true;
  for (const id of ['presetBackup', 'presetPick', 'presetRestore', 'primary', 'restore']) if ($(id)) $(id).dataset.was = $(id).disabled, $(id).disabled = true;
  try { await fn(); }
  catch (e) { say(e.message); }
  finally {
    busy = false;
    for (const id of ['presetBackup', 'presetPick', 'presetRestore', 'primary', 'restore']) if ($(id)) $(id).disabled = $(id).dataset.was === 'true';
  }
}
$('presetBackup').onclick = () => run(async () => {
  say('Connecting to the pedal…');
  const file = await withPedal(link => backupPresets(link, (n, total) => say(`Reading preset ${n + 1} of ${total}… leave the pedal alone`)));
  if (!file.slots.length) throw new Error('The pedal has no saved presets to back up.');
  if (url) URL.revokeObjectURL(url);
  url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 1)], { type: 'application/json' }));
  const link = $('presetLink');
  link.href = url; link.download = `nanocore-presets-${file.created.slice(0, 16).replace(/[:T]/g, '-')}.json`; link.hidden = false;
  link.click();
  document.body.dataset.presetsSaved = 'yes';
  say(`${file.slots.length} presets saved to ${link.download}. Check that it is in your downloads.`);
});
$('presetPick').onclick = () => $('presetFile').click();
$('presetFile').onchange = () => run(async () => {
  const file = $('presetFile').files[0];
  $('presetFile').value = '';
  if (!file) return;
  $('presetChoose').hidden = true;
  loaded = parseBackup(await file.text());
  $('presetList').replaceChildren(...loaded.map((p, i) => {
    const label = document.createElement('label'), box = document.createElement('input');
    box.type = 'checkbox'; box.checked = true; box.value = i;
    label.append(box, `${p.slot + 1}. ${p.name || 'Preset'}`);
    return label;
  }));
  $('presetChoose').hidden = false;
  say(`${loaded.length} presets in this file.`);
});
const boxes = () => [...$('presetList').querySelectorAll('input')];
$('presetAll').onclick = () => boxes().forEach(b => { b.checked = true; });
$('presetNone').onclick = () => boxes().forEach(b => { b.checked = false; });
$('presetRestore').onclick = () => run(async () => {
  const chosen = boxes().filter(b => b.checked).map(b => loaded[Number(b.value)]);
  if (!chosen.length) throw new Error('Tick at least one preset.');
  const slots = chosen.map(p => p.slot + 1).join(', ');
  if (!confirm(`Overwrite ${chosen.length} preset slot(s) on the pedal (${slots})? This cannot be undone.`)) return;
  const r = await withPedal(link => restorePresets(link, chosen, (done, total, slot) => say(`Restoring preset ${slot + 1} (${done + 1} of ${total})… keep USB connected`)));
  say(`${r.done} preset(s) restored and checked.` + (r.converted ? ` ${r.converted} older-format preset(s) were converted by the pedal to its current format.` : ''));
});
