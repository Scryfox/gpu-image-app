/*
 * LoRAs: small add-on files from Civitai that teach a model a character, a style or a concept.
 *
 * The user adds one by pasting its Civitai link; the app looks it up on Civitai's public API
 * (name, base model, trigger words) and keeps it in a list on this device, where it can be
 * turned on or off and given a strength. Turned-on LoRAs are sent with each image to models
 * that can use them: the furry models (on Civitai or Modal) and two Normal models on Modal.
 *
 * Which LoRAs fit which models ("families") mirrors LORA_FAMILIES in modal_service/app.py:
 * a LoRA's Civitai AIR id names its ecosystem ("urn:air:<ecosystem>:lora:..."), and where an
 * ecosystem covers models of different sizes, its base model must match too.
 *
 * Kept in localStorage under LORAS_KEY, as a list of
 *   { versionId, modelId, air, name, versionName, baseModel, family, triggerWords,
 *     downloadable, enabled, strength }
 *
 * Use:
 *   initLoras({ families, apiKey, onTriggerWord });  // once, at start-up (each a function)
 *   refreshLoras()               // after the model changes: shows the LoRAs that fit it
 *   activeLorasFor(family)       // turned-on LoRAs of a family, to send with a job
 *   loraSelection()              // turned-on LoRAs for the model in use, for saved prompts
 *   applyLoraSelection(list)     // turn on exactly these (Reuse, saved prompts)
 *   describeLoras(list)          // "Name 0.8, Other 1" for an image's details line
 */

'use strict';

const LORAS_KEY = 'gpuimg.loras.v1';
/** Most LoRAs turned on at once for one model (the Modal service allows 5). */
const MAX_ACTIVE_LORAS = 5;
const LORA_STRENGTH_MIN = -1;
const LORA_STRENGTH_MAX = 2;
const CIVITAI_PUBLIC_API = 'https://civitai.com/api/v1';
/** Civitai's names for LoRA-style add-ons. */
const LORA_MODEL_TYPES = ['LORA', 'LoCon', 'DoRA'];

/** The families, with the label shown to the user. `baseModels: null` means any. */
const LORA_FAMILIES = {
  sdxl: { ecosystem: 'sdxl', baseModels: null, label: 'SDXL, Pony, Illustrious or NoobAI' },
  zimageturbo: { ecosystem: 'zimageturbo', baseModels: ['ZImageTurbo'], label: 'Z-Image Turbo' },
  'flux2-klein-4b': { ecosystem: 'flux2', baseModels: ['Flux.2 Klein 4B'], label: 'FLUX.2 klein 4B' },
};

/** The family of a Civitai LoRA, from its AIR id and base model; null if no model here fits it. */
function loraFamilyOf(air, baseModel) {
  const ecosystem = String(air).split(':')[2] ?? '';
  const match = Object.entries(LORA_FAMILIES).find(([, family]) =>
    family.ecosystem === ecosystem && (family.baseModels === null || family.baseModels.includes(baseModel)));
  return match ? match[0] : null;
}

/* ------------------------------------------------------------------ */
/* Storage                                                            */
/* ------------------------------------------------------------------ */

const LoraStore = {
  all() {
    try {
      const list = JSON.parse(localStorage.getItem(LORAS_KEY) || '[]');
      return Array.isArray(list) ? list.map(cleanLora).filter(Boolean) : [];
    } catch {
      return [];
    }
  },

  save(list) {
    try { localStorage.setItem(LORAS_KEY, JSON.stringify(list)); } catch { /* storage full or blocked */ }
  },
};

/**
 * A checked copy of a stored or imported LoRA entry (saved-prompt backups can come from
 * anywhere), or null if it isn't usable. Text is only ever shown with textContent.
 */
function cleanLora(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const versionId = Number(entry.versionId);
  const air = String(entry.air ?? '');
  const family = loraFamilyOf(air, String(entry.baseModel ?? ''));
  if (!Number.isInteger(versionId) || versionId <= 0 || !/^urn:air:[a-z0-9.-]+:[a-z]+:civitai:\d+@\d+$/i.test(air) || !family) {
    return null;
  }
  const text = (value, max) => String(value ?? '').slice(0, max);
  const strength = Number(entry.strength);
  return {
    versionId,
    modelId: Number(entry.modelId) || null,
    air,
    name: text(entry.name, 120) || `LoRA ${versionId}`,
    versionName: text(entry.versionName, 80),
    baseModel: text(entry.baseModel, 40),
    family,
    triggerWords: (Array.isArray(entry.triggerWords) ? entry.triggerWords : [])
      .map(word => text(word, 200).trim()).filter(Boolean).slice(0, 12),
    downloadable: entry.downloadable !== false,
    enabled: entry.enabled === true,
    strength: Number.isFinite(strength)
      ? Math.min(LORA_STRENGTH_MAX, Math.max(LORA_STRENGTH_MIN, strength)) : 1,
  };
}

/* ------------------------------------------------------------------ */
/* Looking a LoRA up on Civitai                                       */
/* ------------------------------------------------------------------ */

/**
 * What a pasted link or id points at: { versionId } or { modelId } (its newest version).
 * Accepts model page links (with or without ?modelVersionId=) and AIR ids.
 */
function parseLoraLink(text) {
  const value = text.trim();
  const air = value.match(/^urn:air:[^:]+:[^:]+:civitai:(\d+)@(\d+)$/i);
  if (air) return { versionId: Number(air[2]) };
  const page = value.match(/civitai\.[a-z]+\/models\/(\d+)/i);
  if (page) {
    const version = value.match(/[?&]modelVersionId=(\d+)/i);
    return version ? { versionId: Number(version[1]) } : { modelId: Number(page[1]) };
  }
  throw new Error('Paste the link of a LoRA\'s page on Civitai (it looks like https://civitai.com/models/12345/…).');
}

/** GETs JSON from Civitai's public API; the key, if given, lets it show mature models too. */
async function civitaiPublicJson(path, apiKey) {
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  let response;
  try {
    response = await fetch(`${CIVITAI_PUBLIC_API}${path}`, { headers });
  } catch {
    throw new Error('Couldn\'t reach Civitai. Check the connection and try again.');
  }
  if (response.status === 404) throw new Error('Civitai has no model at that link (it may have been removed).');
  if (!response.ok) throw new Error(`Civitai answered with an error (HTTP ${response.status}). Try again in a moment.`);
  return response.json();
}

/** Looks up a pasted LoRA link and returns a new list entry, or throws an Error to show. */
async function lookUpLora(link, apiKey) {
  let { versionId, modelId } = parseLoraLink(link);
  if (!versionId) {
    const model = await civitaiPublicJson(`/models/${modelId}`, apiKey);
    versionId = model?.modelVersions?.[0]?.id;
    if (!versionId) throw new Error('That Civitai model has no versions to use.');
  }
  const version = await civitaiPublicJson(`/model-versions/${versionId}`, apiKey);
  const model = version.model ?? {};
  const name = model.name || version.name || `LoRA ${versionId}`;
  if (!LORA_MODEL_TYPES.includes(model.type)) {
    throw new Error(`"${name}" is a ${model.type ?? 'different kind of model'}, not a LoRA.`);
  }
  const family = loraFamilyOf(version.air ?? '', version.baseModel ?? '');
  if (!family) {
    const kinds = Object.values(LORA_FAMILIES).map(f => f.label).join('; ');
    throw new Error(`"${name}" is made for ${version.baseModel}. LoRAs here must be made for one of: ${kinds}.`);
  }
  return cleanLora({
    versionId,
    modelId: version.modelId,
    air: version.air,
    name,
    versionName: version.name,
    baseModel: version.baseModel,
    triggerWords: version.trainedWords,
    // Some authors only allow use on Civitai's own generator, not downloads (Modal needs the file).
    downloadable: (version.usageControl ?? 'Download') === 'Download',
    enabled: true,
    strength: 1,
  });
}

/* ------------------------------------------------------------------ */
/* The LoRAs box on the main page                                     */
/* ------------------------------------------------------------------ */

const loraEl = {};
let loraList = [];
let loraHooks = { families: () => [], apiKey: () => '', onTriggerWord: () => {} };

function initLoras({ families, apiKey, onTriggerWord }) {
  loraHooks = { families, apiKey, onTriggerWord };
  for (const id of ['loraBox', 'loraSummary', 'loraList', 'loraEmpty', 'loraLink', 'loraAddBtn', 'loraStatus', 'loraFits']) {
    loraEl[id] = document.getElementById(id);
  }
  loraList = LoraStore.all();
  loraEl.loraAddBtn.addEventListener('click', addLoraFromLink);
  loraEl.loraLink.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); addLoraFromLink(); }
  });
  refreshLoras();
}

/** Turned-on LoRAs of one family, as sent with a job. */
function activeLorasFor(family) {
  if (!family) return [];
  return loraList.filter(lora => lora.family === family && lora.enabled)
    .map(({ versionId, air, name, strength, downloadable, family: f, baseModel, modelId, versionName, triggerWords }) =>
      ({ versionId, air, name, strength, downloadable, family: f, baseModel, modelId, versionName, triggerWords }));
}

/** The turned-on LoRAs that fit the model in use, for saving with a prompt. */
function loraSelection() {
  const families = loraHooks.families();
  return loraList.filter(lora => lora.enabled && families.includes(lora.family)).map(lora => ({ ...lora }));
}

/**
 * Turns on exactly the given LoRAs (with their strengths). Of the others, those that fit the
 * model in use, or share a family with a given one, are turned off; LoRAs for other models are
 * left as they are. LoRAs removed from the list since are added back from the details kept
 * with the image or saved prompt.
 */
function applyLoraSelection(selection) {
  const wanted = (Array.isArray(selection) ? selection : []).map(cleanLora).filter(Boolean);
  const affected = new Set([...loraHooks.families(), ...wanted.map(lora => lora.family)]);
  for (const lora of loraList) {
    if (affected.has(lora.family)) lora.enabled = false;
  }
  for (const lora of wanted) {
    const existing = loraList.find(l => l.versionId === lora.versionId);
    if (existing) {
      existing.enabled = true;
      existing.strength = lora.strength;
    } else {
      loraList.push({ ...lora, enabled: true });
    }
  }
  LoraStore.save(loraList);
  refreshLoras();
}

/** "Name 0.8, Other 1": the LoRAs an image was made with, for its details line. */
function describeLoras(list) {
  return (Array.isArray(list) ? list : [])
    .map(lora => `${String(lora.name ?? 'LoRA')} ${Number(lora.strength)}`).join(', ');
}

/** Shows the box only when the model in use takes LoRAs, listing the LoRAs that fit it. */
function refreshLoras() {
  const families = loraHooks.families().filter(Boolean);
  loraEl.loraBox.hidden = families.length === 0;
  if (families.length === 0) return;

  const shown = loraList.filter(lora => families.includes(lora.family));
  const on = shown.filter(lora => lora.enabled).length;
  loraEl.loraSummary.textContent = on ? `${on} on` : shown.length ? 'all off' : '';
  loraEl.loraEmpty.hidden = shown.length > 0;
  loraEl.loraFits.textContent = `This model takes LoRAs made for ${families.map(f => LORA_FAMILIES[f].label).join(' or ')}.`;
  loraEl.loraList.replaceChildren(...shown.map(renderLora));
}

/** One LoRA in the list: on/off, name, strength, trigger words, remove. */
function renderLora(lora) {
  const item = document.createElement('li');
  item.className = 'lora';

  // Row 1: on/off and name, remove button.
  const head = document.createElement('div');
  head.className = 'lora-head';
  const toggle = document.createElement('label');
  toggle.className = 'check';
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.checked = lora.enabled;
  checkbox.addEventListener('change', () => setLoraEnabled(lora, checkbox));
  const name = document.createElement('span');
  name.className = 'lora-name';
  name.textContent = lora.versionName && lora.versionName !== lora.name ? `${lora.name} · ${lora.versionName}` : lora.name;
  toggle.append(checkbox, name);
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'btn small lora-remove';
  remove.textContent = 'Remove';
  remove.setAttribute('aria-label', `Remove ${lora.name}`);
  remove.addEventListener('click', () => removeLora(lora));
  head.append(toggle, remove);

  // Row 2: strength.
  const strengthRow = document.createElement('label');
  strengthRow.className = 'lora-strength';
  const strengthText = document.createElement('span');
  const slider = document.createElement('input');
  slider.type = 'range';
  slider.min = String(LORA_STRENGTH_MIN);
  slider.max = String(LORA_STRENGTH_MAX);
  slider.step = '0.05';
  slider.value = String(lora.strength);
  slider.setAttribute('aria-label', `Strength of ${lora.name}`);
  const showStrength = () => { strengthText.textContent = `Strength ${Number(slider.value).toFixed(2)}`; };
  showStrength();
  slider.addEventListener('input', showStrength);
  slider.addEventListener('change', () => {
    lora.strength = Number(slider.value);
    LoraStore.save(loraList);
  });
  strengthRow.append(strengthText, slider);

  // Row 3: what it's for, and trigger words to tap into the prompt.
  const about = document.createElement('p');
  about.className = 'hint';
  about.textContent = [
    lora.baseModel,
    lora.downloadable ? null : 'Civitai only: its author doesn\'t allow downloads, so Modal can\'t use it',
    lora.triggerWords.length ? 'Tap a trigger word to add it to your prompt:' : 'No trigger words needed.',
  ].filter(Boolean).join(' · ');
  item.append(head, strengthRow, about);
  if (lora.triggerWords.length) {
    const words = document.createElement('div');
    words.className = 'lora-words';
    for (const word of lora.triggerWords) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'word-chip';
      chip.textContent = word;
      chip.title = word;
      chip.addEventListener('click', () => loraHooks.onTriggerWord(word));
      words.append(chip);
    }
    item.append(words);
  }
  return item;
}

function setLoraEnabled(lora, checkbox) {
  if (checkbox.checked) {
    const onInFamily = loraList.filter(l => l.family === lora.family && l.enabled).length;
    if (onInFamily >= MAX_ACTIVE_LORAS) {
      checkbox.checked = false;
      showLoraStatus(`At most ${MAX_ACTIVE_LORAS} LoRAs can be on at once. Turn one off first.`, true);
      return;
    }
  }
  lora.enabled = checkbox.checked;
  LoraStore.save(loraList);
  hideLoraStatus();
  refreshLoras();
}

function removeLora(lora) {
  loraList = loraList.filter(l => l !== lora);
  LoraStore.save(loraList);
  showLoraStatus(`Removed "${lora.name}".`);
  refreshLoras();
}

/** The Add button: looks up the pasted link and adds the LoRA, turned on. */
async function addLoraFromLink() {
  const link = loraEl.loraLink.value;
  if (!link.trim()) { showLoraStatus('Paste a Civitai LoRA link first.', true); return; }
  loraEl.loraAddBtn.disabled = true;
  showLoraStatus('Looking it up on Civitai…');
  try {
    const lora = await lookUpLora(link, loraHooks.apiKey());
    const existing = loraList.find(l => l.versionId === lora.versionId);
    if (existing) {
      showLoraStatus(`"${existing.name}" is already in your list.`);
    } else {
      // Added turned on, unless the family already has the most allowed.
      const onInFamily = loraList.filter(l => l.family === lora.family && l.enabled).length;
      lora.enabled = onInFamily < MAX_ACTIVE_LORAS;
      loraList.push(lora);
      LoraStore.save(loraList);
      const fits = loraHooks.families().includes(lora.family);
      showLoraStatus(`Added "${lora.name}"${lora.enabled ? '' : ' (off: too many are on)'}.`
        + (fits ? '' : ` It's made for ${LORA_FAMILIES[lora.family].label}, so it shows when such a model is chosen.`));
    }
    loraEl.loraLink.value = '';
    refreshLoras();
  } catch (err) {
    showLoraStatus(err.message, true);
  } finally {
    loraEl.loraAddBtn.disabled = false;
  }
}

function showLoraStatus(message, isProblem = false) {
  loraEl.loraStatus.textContent = message;
  loraEl.loraStatus.classList.toggle('bad', isProblem);
  loraEl.loraStatus.hidden = false;
}

function hideLoraStatus() {
  loraEl.loraStatus.hidden = true;
}
