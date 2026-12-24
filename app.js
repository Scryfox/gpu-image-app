/*
 * app.js — the screen: settings, the Furry / Normal / Video switch, the Generate flow,
 * progress, saving and history.
 * All provider-specific network code lives in providers.js.
 */
'use strict';

/* ------------------------------------------------------------------ */
/* Settings (kept in this browser's localStorage only)                 */
/* ------------------------------------------------------------------ */

const SETTINGS_KEY = 'gpuimg.settings.v1';

const DEFAULT_SETTINGS = {
  provider: 'civitai',
  civitaiKey: '',
  civitaiModel: 'lox-furry-land-v5',
  civitaiCustomModel: '', // model page link or AIR id, for "Other Civitai model"
  modalUrl: '',           // https://<workspace>--gpu-image-api.modal.run
  modalKey: '',           // shared secret with the Modal service (its APP_KEY)
  modalModel: 'lox-furry-land-v5',
  falKey: '',
  falModel: 'fal-ai/flux/schnell',
  gptQuality: 'high',     // detail (and price) of ChatGPT's image models on fal (GPT_QUALITIES)
  safetyFilter: true,     // ask the provider to block explicit images
  runpodKey: '',
  runpodEndpoint: RUNPOD_DEFAULT_ENDPOINT,
  runpodTemplate: RUNPOD_DEFAULT_TEMPLATE,
  imageCount: 1,          // images per Generate tap (the "Images" chips)
  modalCompareAll: false, // Modal: one image with each model of the mode per tap ("Every model")
  modalCompareFurryOnly: false, // …in Furry mode, only with the furry models ("Every furry model")
  styleId: '',            // the Style menu's choice (styles.js); '' means none
  twoCharacters: null,    // the "Two characters" option: { on, left, right } (two-characters.js)
  demoMode: 'furry',      // the Demo provider has no models, so it keeps its mode here
  // Also kept (see migrateSettings), both keyed by mode ('furry', 'normal', 'video'):
  //   modeProviders: the provider last used for that mode, so switching back returns to it;
  //   modalPicks:    the Modal model (or EVERY_MODEL, EVERY_FURRY_MODEL) last chosen in that mode.
};

/** Most images one Generate tap can make. */
const MAX_IMAGE_COUNT = 4;

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    return migrateSettings({ ...DEFAULT_SETTINGS, ...saved });
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/**
 * Earlier versions ran the furry models on fal.ai, which retired that endpoint.
 * Anyone who had one of them chosen is moved to the same kind of model on Civitai.
 */
function migrateSettings(loaded) {
  const furryOnFal = { 'lox-furry-land-v5': 'lox-furry-land-v5', 'nova-furry-xl-v12': 'nova-furry-xl-v18' };
  if (!FAL_MODELS.some(m => m.id === loaded.falModel)) {
    if (loaded.provider === 'fal') {
      loaded.provider = 'civitai';
      loaded.civitaiModel = furryOnFal[loaded.falModel] ?? DEFAULT_SETTINGS.civitaiModel;
    }
    loaded.falModel = DEFAULT_SETTINGS.falModel;
  }
  delete loaded.falCustomModel;
  // Copies, so changing them never changes DEFAULT_SETTINGS.
  loaded.modeProviders = { ...(loaded.modeProviders ?? {}) };
  loaded.modalPicks = { ...(loaded.modalPicks ?? {}) };
  return loaded;
}

function saveSettings(settings) {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* private mode: keep in memory */ }
}

/* ------------------------------------------------------------------ */
/* History: generated images kept on the phone in IndexedDB.           */
/* Falls back to memory (lost on reload) if IndexedDB is unavailable.  */
/* ------------------------------------------------------------------ */

const History = {
  db: null,
  memory: [],

  async open() {
    try {
      this.db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('gpuimg', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('images', { keyPath: 'id' });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    } catch {
      this.db = null;
    }
  },

  /** Runs one request against the "images" store and resolves with its result. */
  run(mode, action) {
    return new Promise((resolve, reject) => {
      const store = this.db.transaction('images', mode).objectStore('images');
      const request = action(store);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  },

  async add(item) {
    if (!this.db) { this.memory.unshift(item); return; }
    await this.run('readwrite', store => store.put(item));
  },

  async remove(id) {
    if (!this.db) { this.memory = this.memory.filter(i => i.id !== id); return; }
    await this.run('readwrite', store => store.delete(id));
  },

  /** Deletes the items with these ids, in one go. */
  async removeMany(ids) {
    const doomed = new Set(ids);
    if (!this.db) { this.memory = this.memory.filter(i => !doomed.has(i.id)); return; }
    await new Promise((resolve, reject) => {
      const transaction = this.db.transaction('images', 'readwrite');
      const store = transaction.objectStore('images');
      for (const id of doomed) store.delete(id);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
    });
  },

  /** Newest first. */
  async all() {
    const items = this.db ? await this.run('readonly', store => store.getAll()) : [...this.memory];
    return items.sort((a, b) => b.createdAt - a.createdAt);
  },
};

/* ------------------------------------------------------------------ */
/* Page elements                                                       */
/* ------------------------------------------------------------------ */

const $ = id => document.getElementById(id);
const el = {
  form: $('genForm'),
  modeChips: $('modeChips'),
  modeHint: $('modeHint'),
  modeNotice: $('modeNotice'),
  promptLabel: $('promptLabel'),
  prompt: $('prompt'),
  modelRow: $('modelRow'),
  modelLabel: $('modelLabel'),
  modelSelect: $('modelSelect'),
  countHint: $('countHint'),
  countChips: $('countChips'),
  countLegend: $('countLegend'),
  sizeHint: $('sizeHint'),
  advanced: $('advanced'),
  stepsField: $('stepsField'),
  seedField: $('seedField'),
  steps: $('steps'),
  seed: $('seed'),
  seedLock: $('seedLock'),
  seedLockValue: $('seedLockValue'),
  randomSeed: $('randomSeedBtn'),
  negative: $('negative'),
  guidance: $('guidance'),
  useQualityTags: $('useQualityTags'),
  qualityTagsText: $('qualityTagsText'),
  leadInHint: $('leadInHint'),
  angleHint: $('angleHint'),
  characterLeft: $('characterLeft'),
  characterRight: $('characterRight'),
  checkpointOnly: document.querySelectorAll('[data-checkpoint-only]'),
  generate: $('generateBtn'),
  providerLine: $('providerLine'),
  error: $('error'),
  stage: $('stage'),
  placeholder: $('placeholder'),
  media: $('resultMedia'),     // wraps the image and the video; swipes move it
  image: $('resultImage'),
  video: $('resultVideo'),
  play: $('playBtn'),
  sound: $('soundBtn'),
  newer: $('newerBtn'),
  older: $('olderBtn'),
  counter: $('counter'),
  progress: $('progress'),
  progressMessage: $('progressMessage'),
  elapsed: $('elapsed'),
  cancel: $('cancelBtn'),
  steps_: document.querySelectorAll('#progressSteps li'),
  actions: $('resultActions'),
  caption: $('resultCaption'),
  captionToggle: $('captionToggle'),
  save: $('saveBtn'),
  reuse: $('reuseBtn'),
  remove: $('deleteBtn'),
  note: $('resultNote'),
  historyGrid: $('historyGrid'),
  historyTitle: $('historyTitle'),
  historyEmpty: $('historyEmpty'),
  // Settings dialog
  settingsBtn: $('settingsBtn'),
  dialog: $('settingsDialog'),
  settingsForm: $('settingsForm'),
  sProvider: $('sProvider'),
  sFalKey: $('sFalKey'),
  sFalModel: $('sFalModel'),
  sGptQuality: $('sGptQuality'),
  sCivitaiKey: $('sCivitaiKey'),
  sCivitaiModel: $('sCivitaiModel'),
  sCivitaiCustom: $('sCivitaiCustom'),
  sCivitaiCustomRow: $('sCivitaiCustomRow'),
  sModalUrl: $('sModalUrl'),
  sModalKey: $('sModalKey'),
  sModalModel: $('sModalModel'),
  genModalKey: $('genModalKeyBtn'),
  copyModalKey: $('copyModalKeyBtn'),
  modalKeyHint: $('modalKeyHint'),
  sSafety: $('sSafety'),
  sRunpodKey: $('sRunpodKey'),
  sRunpodEndpoint: $('sRunpodEndpoint'),
  sRunpodTemplate: $('sRunpodTemplate'),
  resetTemplate: $('resetTemplateBtn'),
  clearHistory: $('clearHistoryBtn'),
  closeSettings: $('closeSettingsBtn'),
};

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

let settings = loadSettings();
let currentItem = null;      // the history item shown in the big preview
let currentObjectUrl = null; // blob: URL for that preview, revoked when replaced
let currentPosterUrl = null; // blob: URL for a video's still frame, revoked when replaced
let soundOn = false;         // whether videos play with sound (the user turned it on this visit)
let activeRun = null;        // { controller, timer, wakeLock, record } while a job is followed
const thumbUrls = new Map(); // history item id -> blob: URL for its thumbnail

/* ------------------------------------------------------------------ */
/* Generate: request GPU -> generate -> download -> display           */
/* ------------------------------------------------------------------ */

/** Order of the progress steps shown on screen. */
const STAGES = ['queue', 'running', 'download', 'done'];

function setStage(stage, message) {
  const index = STAGES.indexOf(stage);
  el.steps_.forEach((li, i) => {
    li.classList.toggle('done', i < index || stage === 'done');
    li.classList.toggle('active', i === index && stage !== 'done');
  });
  if (message) el.progressMessage.textContent = message;
}

/**
 * Shows "Seed fixed at N" above Generate whenever the Seed box (inside Advanced) has a value,
 * unless the chosen model has no seeds.
 */
function updateSeedLock() {
  const seed = parseInt(el.seed.value, 10);
  el.seedLock.hidden = !Number.isFinite(seed) || !modelOptions().hasSeed;
  if (Number.isFinite(seed)) el.seedLockValue.textContent = String(seed);
}

/** How many images (or videos) the count chips ask for (1-4). */
function selectedCount() {
  const checked = document.querySelector('input[name="count"]:checked');
  return Math.min(MAX_IMAGE_COUNT, Math.max(1, parseInt(checked?.value, 10) || 1));
}

/** Checks the chip for the saved count and shows the billing hint when it's above 1. */
function showImageCount(count) {
  const input = document.querySelector(`input[name="count"][value="${count}"]`);
  if (input) input.checked = true;
  const { noun, nouns } = MODES[currentMode()];
  el.countLegend.textContent = capitalize(nouns);
  // In "Every model" mode the number of images is the number of models.
  const everyModel = isModalCompareAll(settings);
  el.countChips.hidden = everyModel;
  el.countHint.hidden = !everyModel && count <= 1;
  el.countHint.textContent = everyModel
    ? `One ${noun} with each of the ${modalCompareModels(settings).length} models, all with the same seed. Each is billed separately.`
    : `Each ${noun} ${modelOptions().hasSeed ? 'gets its own seed' : 'is different'} and is billed separately. `
      + 'They appear one at a time as they finish.';
}

/** The Shape chip that is checked: 'square', 'portrait' or 'landscape'. */
function selectedShape() {
  return document.querySelector('input[name="size"]:checked')?.value ?? 'square';
}

/** Checks a Shape chip. */
function selectShape(shape) {
  const input = document.querySelector(`input[name="size"][value="${shape}"]`);
  if (input) input.checked = true;
}

/** Width and height for the chosen shape with the chosen model (each model has its own sizes). */
function selectedSize(forSettings = settings) {
  const { sizes } = modelOptions(forSettings);
  const [width, height] = sizes[selectedShape()] ?? sizes.square;
  return { width, height };
}

/** Shows the pixel size under the Shape chips ("Every model" may use several). */
function showSizeHint() {
  const sizesInUse = isModalCompareAll(settings)
    ? modalCompareModels(settings).map(model => selectedSize({ ...settings, modalModel: model.id }))
    : [selectedSize()];
  const labels = [...new Set(sizesInUse.map(({ width, height }) => `${width}×${height}`))];
  el.sizeHint.textContent = `${labels.join(' or ')} pixels`;
}

function capitalize(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/* ------------------------------------------------------------------ */
/* The job in progress, saved on the phone as soon as the provider    */
/* accepts it. If the browser is closed, the GPU keeps working, and   */
/* the app picks the job up again the next time it opens.             */
/* ------------------------------------------------------------------ */

const PENDING_KEY = 'gpuimg.pending.v1';
const PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000; // after a day, providers have dropped the result

/*
 * A saved record looks like:
 *   { providerId, startedAt, display,
 *     total,      // images asked for in this batch
 *     entries,    // images still on their way: [{ index, job, ticket }], in order
 *     problems }  // messages for images in this batch that failed for good
 */

function loadPending() {
  try {
    const record = normalizePending(JSON.parse(localStorage.getItem(PENDING_KEY) || 'null'));
    if (record && Date.now() - record.startedAt < PENDING_MAX_AGE_MS && PROVIDERS[record.providerId]) return record;
  } catch { /* storage blocked or corrupt: nothing to resume */ }
  clearPending();
  return null;
}

/** Upgrades a record saved by the single-image version of the app ({ job, ticket }). */
function normalizePending(record) {
  if (!record) return null;
  if (!record.entries && record.ticket) {
    record.entries = [{ index: 1, job: record.job, ticket: record.ticket }];
    record.total = 1;
    delete record.job;
    delete record.ticket;
  }
  if (!Array.isArray(record.entries) || record.entries.length === 0) return null;
  record.total ??= record.entries.length;
  record.problems ??= [];
  return record;
}

function savePending(record) {
  try { localStorage.setItem(PENDING_KEY, JSON.stringify(record)); } catch { /* can't resume after closing, but the run continues */ }
}

function clearPending() {
  try { localStorage.removeItem(PENDING_KEY); } catch { /* nothing saved */ }
}

/* ------------------------------------------------------------------ */
/* Starting new images                                                 */
/* ------------------------------------------------------------------ */

async function startGeneration() {
  if (activeRun) return;

  // One batch at a time: if earlier images are still out there, follow them instead.
  const earlier = loadPending();
  if (earlier) {
    showError('Your earlier images are still on their way, so they come first. Tap Cancel to drop them.');
    followJob(earlier, { resumed: true });
    return;
  }

  const prompt = el.prompt.value.trim();
  if (!prompt) {
    showError(charactersInUse()
      ? 'Describe the scene first: where the two are.'
      : `Type a description of the ${MODES[currentMode()].noun} first.`);
    el.prompt.focus();
    return;
  }
  const characters = charactersInUse();
  if (characters && !(characters.left && characters.right)) {
    showError('Describe both characters, or turn off "Two characters".');
    (characters.left ? el.characterRight : el.characterLeft).focus();
    return;
  }
  const provider = PROVIDERS[settings.provider];
  const options = modelOptions();
  const style = selectedStyle();
  const plans = planJobs(provider, prompt, style, characters);
  const count = plans.length;
  const usesCheckpoint = optionsInUse().some(model => model.isCheckpoint); // so negative prompt and CFG apply

  // Everything needed to finish these images later, even after the app is closed.
  const record = {
    providerId: provider.id,
    startedAt: Date.now(),
    total: count,
    entries: [],
    problems: [],
    // What to show and remember in history (the user's own words, not the added tags).
    display: {
      prompt,
      mode: options.mode, // 'furry', 'normal' or 'video'
      negativePrompt: usesCheckpoint ? el.negative.value.trim() : '',
      guidance: usesCheckpoint && el.guidance.value ? parseFloat(el.guidance.value) : null,
      style: style ? { id: style.id, name: style.name, text: style.text } : null,
      characters, // { left, right } for a picture of two, or null
    },
  };

  hideError();
  await beginRun(record.startedAt);
  const { signal } = activeRun.controller;

  // Hand every image to the provider up front. Each is saved as soon as it's accepted,
  // so closing the app mid-way loses nothing that has started.
  for (let index = 1; index <= count; index++) {
    setStage('queue', count > 1
      ? `Sending request ${index} of ${count} to ${provider.label}…`
      : `Sending your request to ${provider.label}…`);
    const { job, label } = plans[index - 1];
    try {
      const ticket = await provider.submit(job, settings, signal);
      record.entries.push({ index, job, ticket, label });
      savePending(record);
    } catch (err) {
      if (err.name === 'AbortError') {
        cancelEntries(provider, record.entries);
        clearPending();
        endRun();
        showError('Cancelled.');
        return;
      }
      if (label) {
        // "Every model" mode: one model failing to start (e.g. not downloaded) doesn't stop the others.
        record.problems.push(`${label}: ${errorMessage(err)}`);
        if (index < count) continue;
        if (record.entries.length === 0) {
          endRun();
          showError(record.problems.join('\n'));
          return;
        }
        savePending(record);
        break;
      }
      if (record.entries.length === 0) {
        // Nothing started: same as a single failed image.
        endRun();
        showError(errorMessage(err));
        return;
      }
      // Some images started: finish those, and say why the rest didn't.
      record.problems.push(`Only ${record.entries.length} of ${count} images could be started. ${errorMessage(err)}`);
      savePending(record);
      break;
    }
  }
  await followJob(record);
}

/**
 * The jobs for one tap of Generate, each { job, label }:
 *  - normally, the chosen number of images of the chosen model, each with its own seed
 *    (seed, seed+1, … when one is typed in, so the batch can be repeated);
 *  - in "Every model" mode, one image with each Modal model of the current mode (Furry, Normal
 *    or Video), all with the same seed, so the models can be compared. Each model brings its
 *    own size for the chosen shape, quality tags, negative prompt and CFG.
 * Anything typed under Advanced (negative prompt, CFG, steps) applies to every image, except
 * that models with a fixed number of steps always use their own.
 */
function planJobs(provider, prompt, style = null, characters = null) {
  const seedInput = parseInt(el.seed.value, 10);
  const randomSeed = () => Math.floor(Math.random() * 2 ** 31);
  const typedNegative = el.negative.value.trim();
  const typedGuidance = parseFloat(el.guidance.value);
  const typedSteps = parseInt(el.steps.value, 10);

  /** One job for the model chosen in `modelSettings`. */
  function jobFor(modelSettings, seed, modelId) {
    const options = modelOptions(modelSettings);
    const addTags = options.isCheckpoint && el.useQualityTags.checked && options.qualityTags;
    const { width, height } = selectedSize(modelSettings);
    const defaultSteps = provider.defaultSteps(modelSettings);
    return {
      ...(characters
        ? twoCharacterPrompt({
          scene: prompt, characters, options, qualityTags: addTags ? options.qualityTags : '', styleText: style?.text ?? '',
        })
        : { prompt: fullPrompt(prompt, style, options, addTags) }),
      negativePrompt: typedNegative || options.negative,
      guidance: Number.isFinite(typedGuidance) ? typedGuidance : options.guidance,
      width,
      height,
      steps: options.fixedSteps ? defaultSteps : (typedSteps || defaultSteps),
      seed,
      // The turned-on LoRAs made for this model's family (none for models that don't take them).
      loras: activeLorasFor(options.loraFamily),
      ...(modelId ? { modelId } : {}),
    };
  }

  if (isModalCompareAll(settings)) {
    const seed = Number.isFinite(seedInput) ? seedInput : randomSeed();
    return modalCompareModels(settings).map(model => ({
      label: model.shortName ?? model.label,
      job: jobFor({ ...settings, modalModel: model.id }, seed, model.id),
    }));
  }
  return Array.from({ length: selectedCount() }, (_, i) => ({
    label: null,
    job: jobFor(settings, Number.isFinite(seedInput) ? seedInput + i : randomSeed()),
  }));
}

/**
 * The prompt a model gets: the user's words plus what the app adds.
 * Quality tags (SDXL checkpoints) or the furry lead-in (general models in Furry mode) go first:
 * that's where models weigh them most. The chosen style's text goes at the end. If the user
 * asks for a camera angle, wording for that is added where it helps (see camera-angle.js):
 * tags for the checkpoints, or an opening sentence for the general models.
 */
function fullPrompt(prompt, style, options, addTags) {
  const angle = angleWording(prompt, options);
  const words = [
    addTags ? options.qualityTags : '',
    options.isCheckpoint ? angle : '',
    options.promptLeadIn,
    prompt,
    style?.text ?? '',
  ].filter(Boolean).join(', ');
  return angle && !options.isCheckpoint ? `${angle}. ${words}` : words;
}

/** Asks the provider to stop every image still on its way (best effort). */
function cancelEntries(provider, entries) {
  for (const entry of entries) {
    Promise.resolve()
      .then(() => provider.cancel(entry.ticket, settings))
      .catch(err => console.warn('Cancel request failed', err));
  }
}

/* ------------------------------------------------------------------ */
/* Following a batch to the end: for each image, in order,           */
/* wait -> download -> save -> show.                                  */
/* Used for new batches and for ones picked up after the app reopens. */
/* ------------------------------------------------------------------ */

async function followJob(record, { resumed = false } = {}) {
  if (!activeRun) await beginRun(record.startedAt);
  activeRun.record = record;
  const { signal } = activeRun.controller;
  const provider = PROVIDERS[record.providerId];
  const isBatch = record.total > 1;
  // Batches saved before modes existed were all images.
  const { noun, nouns } = MODES[record.display?.mode] ?? MODES.furry;
  if (resumed) setStage('queue', `Picking up the ${isBatch ? nouns : noun} you started earlier…`);

  let lastFinishedAt = record.startedAt; // for each image's own generation time
  try {
    while (record.entries.length > 0) {
      const entry = record.entries[0];
      // In a batch, every progress message says which image it is about.
      const name = entry.label
        ? `${entry.label} (${entry.index} of ${record.total})`
        : `${capitalize(noun)} ${entry.index} of ${record.total}`;
      const prefix = isBatch ? `${name}: ` : '';
      const report = (stage, message) => setStage(stage, message && prefix + message);

      try {
        const item = await makeHistoryItem(provider, record, entry, report, signal, {
          // Generation time is only meaningful if the app stayed open the whole way.
          timedFrom: resumed ? null : lastFinishedAt,
        });
        // The newest item goes on screen, even if an older one was being looked at, unless
        // another mode was opened meanwhile: then it waits in that mode's History.
        await History.add(item);
        if (itemMode(item) === currentMode()) {
          await renderHistory();
          showItem(item);
        } else {
          announceInOtherMode(item);
        }
      } catch (err) {
        // Cancel and "still working, try later" end the whole batch (handled below).
        if (err.name === 'AbortError' || err.retryable) throw err;
        // Anything else failed only this image: note it and carry on with the rest.
        const message = errorMessage(err);
        record.problems.push(isBatch ? `${entry.label ?? `${capitalize(noun)} ${entry.index}`}: ${message}`
          : resumed ? `Couldn't finish your earlier ${noun}. ${message}` : message);
      }

      // This image is finished, one way or the other.
      record.entries.shift();
      lastFinishedAt = Date.now();
      if (record.entries.length > 0) savePending(record); else clearPending();
    }

    setStage('done', 'Done');
    if (record.problems.length > 0) showError(record.problems.join('\n'));
    else hideError();
  } catch (err) {
    if (err.name === 'AbortError') {
      // Only the Cancel button aborts.
      cancelEntries(provider, record.entries);
      clearPending();
      showError(isBatch
        ? `Cancelled. The provider was asked to stop the remaining ${nouns}.`
        : 'Cancelled. The provider was asked to stop the job.');
    } else {
      // Retryable: the images are still at the provider, so keep them saved and try again later.
      const waiting = record.entries.length;
      showError(`${errorMessage(err)} ${waiting > 1 ? `Your ${waiting} remaining ${nouns} are` : `Your ${noun} is`} still being made; `
        + `${waiting > 1 ? 'they' : 'it'} will be picked up when you're back online or reopen the app.`);
    }
  } finally {
    endRun();
  }
}

/**
 * One image (or video) of a batch, from the provider's GPU to a history item.
 * Steps 1-2: the GPU makes it (it may already be done). Step 3: download it.
 */
async function makeHistoryItem(provider, record, entry, report, signal, { timedFrom }) {
  const result = await provider.wait(entry.ticket, settings, report, signal);
  const isVideo = !!result.videoBlob;
  report('download', `Downloading the ${isVideo ? 'video' : 'image'} to your phone…`);
  const downloaded = await downloadResult(result, signal);

  const { job } = entry;
  const { display } = record;
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    createdAt: Date.now(),
    kind: isVideo ? 'video' : 'image', // items saved before videos existed have no kind: images
    mode: display.mode ?? null,         // 'furry', 'normal' or 'video'
    prompt: display.prompt,
    provider: provider.label,
    model: result.model,
    width: job.width,
    height: job.height,
    steps: job.steps,
    negativePrompt: display.negativePrompt,
    guidance: display.guidance,
    style: display.style ?? null,    // { id, name, text } of the Style used, if any
    characters: display.characters ?? null, // { left, right, stacked? }: `prompt` is then the scene they share
    loras: job.loras ?? [],          // the LoRAs used (see loras.js); items from before LoRAs: none
    seed: result.noSeed ? null : result.seed ?? job.seed, // null: the model has no seeds
    seconds: timedFrom == null ? null : Math.round((Date.now() - timedFrom) / 1000),
    blob: downloaded.blob,           // the image or MP4 video; null if only a link could be kept
    posterBlob: downloaded.posterBlob ?? null, // videos: a still frame for thumbnails
    remoteUrl: downloaded.remoteUrl, // the provider's link, when there is one
  };
}

/** Picks up a saved job if there is one and nothing is running. */
function resumePendingJob() {
  if (activeRun) return;
  const record = loadPending();
  if (record) followJob(record, { resumed: true });
}

function errorMessage(err) {
  if (err instanceof ProviderError) return err.message;
  console.error(err);
  return `Something went wrong: ${err.message}`;
}

/** Shows the progress panel and starts the elapsed-time clock. */
async function beginRun(startedAt) {
  const tick = () => { el.elapsed.textContent = formatElapsed(Date.now() - startedAt); };
  activeRun = {
    controller: new AbortController(),
    timer: setInterval(tick, 500),
    wakeLock: null,
    record: null,
  };
  tick();
  setBusy(true);
  activeRun.wakeLock = await requestWakeLock();
}

function endRun() {
  if (!activeRun) return;
  clearInterval(activeRun.timer);
  activeRun.wakeLock?.release().catch(() => {});
  activeRun = null;
  setBusy(false);
}

/** "42s", "3m 05s" or "2h 10m". */
function formatElapsed(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * Turns the provider's result into a Blob saved on the phone.
 * Videos (Modal) and some images arrive as data already; images given as a link are fetched.
 * If the image host doesn't allow the download (no CORS), keep its link and display that instead.
 */
async function downloadResult(result, signal) {
  if (result.videoBlob) return { blob: result.videoBlob, posterBlob: result.posterBlob, remoteUrl: null };
  if (result.imageBlob) return { blob: result.imageBlob, remoteUrl: null };

  const url = result.imageUrl;
  const remoteUrl = url.startsWith('data:') ? null : url;
  try {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    // Civitai redirects withheld images to a blurred placeholder: never save that as the result.
    if (/\/blobs\/blocked\//.test(response.url)) {
      throw new ProviderError('Civitai withheld this image as mature content and sent a blurred placeholder. Reword the prompt to keep it PG-13, or use yellow Buzz with the safety filter off.');
    }
    const blob = await response.blob();
    if (blob.size === 0) throw new Error('empty file');
    return { blob, remoteUrl };
  } catch (err) {
    if (err.name === 'AbortError' || err instanceof ProviderError) throw err;
    console.warn('Could not download a copy of the image; showing the link instead.', err);
    return { blob: null, remoteUrl: url };
  }
}

function cancelGeneration() {
  activeRun?.controller.abort();
}

/** Keeps the screen on while a GPU job runs, where the browser supports it. */
async function requestWakeLock() {
  try { return await navigator.wakeLock?.request('screen'); } catch { return null; }
}

/* ------------------------------------------------------------------ */
/* Showing results                                                     */
/* ------------------------------------------------------------------ */

function setBusy(busy) {
  el.generate.disabled = busy;
  el.generate.textContent = busy ? 'Generating…' : 'Generate';
  el.progress.hidden = !busy;
  el.stage.classList.toggle('busy', busy);
  if (busy) el.stage.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function showError(message) {
  el.error.textContent = message;
  el.error.hidden = false;
}

function hideError() {
  el.error.hidden = true;
}

/** Puts a history item in the big preview, with its Save / Reuse / Delete buttons. */
function showItem(item) {
  currentItem = item;
  releasePreviewUrls();
  currentObjectUrl = item.blob ? URL.createObjectURL(item.blob) : null;
  const source = currentObjectUrl ?? item.remoteUrl;
  const description = describeScene(item.prompt, item.characters);

  if (item.kind === 'video') {
    stopVideo();
    el.image.hidden = true;
    el.image.removeAttribute('src');
    currentPosterUrl = item.posterBlob ? URL.createObjectURL(item.posterBlob) : null;
    if (currentPosterUrl) el.video.poster = currentPosterUrl; else el.video.removeAttribute('poster');
    el.video.src = source;
    el.video.setAttribute('aria-label', description);
    el.video.hidden = false;
    playVideo();
  } else {
    stopVideo();
    el.image.src = source;
    el.image.alt = description;
    el.image.hidden = false;
  }
  el.placeholder.hidden = true;
  el.stage.style.aspectRatio = `${item.width} / ${item.height}`;

  el.caption.textContent = description;
  el.note.textContent = [
    item.provider,
    item.model,
    item.style ? `${item.style.name} style` : null,
    item.loras?.length ? `LoRAs: ${describeLoras(item.loras)}` : null,
    `${item.width}×${item.height}`,
    item.seed != null ? `seed ${item.seed}` : null,
    item.seconds != null ? `${item.seconds}s` : null,
  ].filter(Boolean).join(' · ');
  if (!item.blob) el.note.textContent += ' · stored as a link only (it may expire)';
  el.actions.hidden = false;
  collapseCaption(); // measured once the caption is on screen
  updatePaging();
}

/**
 * Shows the prompt under the image as a single line, with "More" when it doesn't fit,
 * so a long prompt doesn't push the buttons down.
 */
function collapseCaption() {
  el.caption.classList.add('collapsed');
  el.captionToggle.textContent = 'More';
  el.captionToggle.setAttribute('aria-expanded', 'false');
  el.captionToggle.hidden = el.caption.scrollWidth <= el.caption.clientWidth;
}

/** "More" shows the whole prompt; "Less" folds it back to one line. */
function toggleCaption() {
  const expand = el.caption.classList.contains('collapsed');
  el.caption.classList.toggle('collapsed', !expand);
  el.captionToggle.textContent = expand ? 'Less' : 'More';
  el.captionToggle.setAttribute('aria-expanded', String(expand));
}

function clearPreview() {
  currentItem = null;
  stopVideo();
  releasePreviewUrls();
  el.image.hidden = true;
  el.image.removeAttribute('src');
  el.placeholder.hidden = false;
  el.stage.style.aspectRatio = '';
  el.actions.hidden = true;
  updatePaging();
}

/** Frees the blob: URLs of the item that was on screen. */
function releasePreviewUrls() {
  if (currentObjectUrl) URL.revokeObjectURL(currentObjectUrl);
  if (currentPosterUrl) URL.revokeObjectURL(currentPosterUrl);
  currentObjectUrl = null;
  currentPosterUrl = null;
}

/* ---- Video playback: loops on screen; play/pause and sound buttons over it ---- */

/** Starts the shown video. Phones only autoplay silent video, so sound waits for a tap on "Sound". */
function playVideo() {
  el.video.muted = !soundOn;
  el.video.play().catch(() => {
    // Not allowed with sound (no recent tap) or not playable here: try silently, else wait for Play.
    if (!el.video.muted) {
      el.video.muted = true;
      el.video.play().catch(() => {}).finally(updateVideoButtons);
    }
    updateVideoButtons();
  });
  updateVideoButtons();
}

/** Stops and unloads the video, so it stops using memory and battery when an image is shown. */
function stopVideo() {
  if (el.video.hidden) return;
  el.video.pause();
  el.video.removeAttribute('src');
  el.video.removeAttribute('poster');
  el.video.load();
  el.video.hidden = true;
  updateVideoButtons();
}

function togglePlay() {
  if (el.video.paused) playVideo(); else el.video.pause();
  updateVideoButtons();
}

/** Sound on or off, for this video and the next ones (until the app is closed). */
function toggleSound() {
  soundOn = el.video.muted; // was muted: the user wants sound
  el.video.muted = !soundOn;
  updateVideoButtons();
}

/** The buttons show only over a video, and say what tapping them does next. */
function updateVideoButtons() {
  const showing = !el.video.hidden;
  el.play.hidden = !showing;
  el.sound.hidden = !showing;
  el.play.textContent = el.video.paused ? 'Play' : 'Pause';
  el.sound.textContent = el.video.muted ? 'Sound off' : 'Sound on';
  el.sound.setAttribute('aria-pressed', String(!el.video.muted));
}

/* ------------------------------------------------------------------ */
/* Paging through History in the big preview (swipe, arrows, keys)     */
/* Images run oldest to newest, left to right, like a camera roll:     */
/* step +1 (swipe left, ›, →) is a newer image. Note that historyItems */
/* itself is stored newest first.                                      */
/* ------------------------------------------------------------------ */

/** Position of the shown image in History, or -1. */
function currentIndex() {
  return currentItem ? historyItems.findIndex(i => i.id === currentItem.id) : -1;
}

/** The image `step` places away from the one shown (+1 newer, -1 older), if there is one. */
function pageAt(step) {
  const index = currentIndex();
  return index < 0 ? null : historyItems[index - step] ?? null;
}

function showPage(step) {
  const item = pageAt(step);
  if (item) showItem(item);
}

/** Shows or hides the arrows and the "3 of 12" counter, and marks the shown thumbnail. */
function updatePaging() {
  const index = currentIndex();
  const paging = index >= 0 && historyItems.length > 1;
  el.older.hidden = !paging || !pageAt(-1);
  el.newer.hidden = !paging || !pageAt(1);
  el.counter.hidden = !paging;
  // Counted from the oldest, so the newest image is "12 of 12".
  if (paging) el.counter.textContent = `${historyItems.length - index} of ${historyItems.length}`;
  el.historyGrid.querySelectorAll('.thumb').forEach(thumb => {
    thumb.classList.toggle('current', thumb.dataset.id === currentItem?.id);
  });
}

/**
 * Saves the image or video to the phone. On phones the share sheet is the reliable way
 * ("Save Image"/"Save Video" on iPhone, "Save to device"/Photos on Android); elsewhere it downloads.
 */
async function saveCurrent() {
  const item = currentItem;
  if (!item) return;
  if (!item.blob) { window.open(item.remoteUrl, '_blank', 'noopener'); return; }

  const fallbackType = item.kind === 'video' ? 'video/mp4' : 'image/png';
  const type = item.blob.type || fallbackType;
  const extension = (type.split('/')[1] || 'png').replace('jpeg', 'jpg');
  const name = `${item.prompt.slice(0, 40).replace(/[^\w]+/g, '-').replace(/^-|-$/g, '') || item.kind || 'image'}-${item.seed ?? item.createdAt}.${extension}`;
  const file = new File([item.blob], name, { type });

  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return;
    } catch (err) {
      if (err.name === 'AbortError') return; // the user closed the share sheet
    }
  }
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
}

/* ------------------------------------------------------------------ */
/* Form contents, for saved prompts (see saved-prompts.js)             */
/* ------------------------------------------------------------------ */

/** The parts of the form a saved prompt keeps. The shape is kept as the current model's size. */
function readPromptForm() {
  const { width, height } = selectedSize();
  const steps = parseInt(el.steps.value, 10);
  const guidance = parseFloat(el.guidance.value);
  return {
    prompt: el.prompt.value.trim(),
    negativePrompt: el.negative.value.trim(),
    width,
    height,
    steps: Number.isFinite(steps) ? steps : null,
    guidance: Number.isFinite(guidance) ? guidance : null,
    styleId: selectedStyle()?.id ?? '',
    loras: loraSelection(),
    characters: cleanCharacters(charactersInUse()),
  };
}

/** Puts a saved prompt back into the form. The seed is cleared so each use makes a new image. */
function fillPromptForm(entry) {
  if (entry.characters) switchMode('furry'); // the only mode with two characters
  el.prompt.value = entry.prompt;
  fillCharacters(entry.characters ?? null);
  el.negative.value = entry.negativePrompt ?? '';
  el.steps.value = entry.steps ?? '';
  el.guidance.value = entry.guidance ?? '';
  el.seed.value = '';
  updateSeedLock();
  // Prompts saved before styles existed have no styleId: leave the current style alone.
  if (entry.styleId !== undefined) restoreStyle(entry.styleId);
  // Likewise prompts saved before LoRAs existed leave the LoRAs alone.
  if (entry.loras !== undefined) applyLoraSelection(entry.loras);
  selectShape(shapeOf(entry.width, entry.height));
  showSizeHint();
  el.prompt.focus();
}

/**
 * Puts a remembered style back in the Style menu ('' = none). A style that has since
 * been deleted can't be restored, so the menu goes to None and the user is told.
 */
function restoreStyle(styleId, styleName) {
  if (selectStyle(styleId)) return;
  selectStyle('');
  showError(`The style${styleName ? ` "${styleName}"` : ''} was deleted, so no style is chosen now.`);
}

/**
 * Copies the shown image's prompt and settings into the form. The seed is left random, so
 * reusing a prompt makes new variations; the image's seed is in its caption to type in.
 */
function reuseCurrent() {
  if (!currentItem) return;
  el.prompt.value = currentItem.prompt;
  fillCharacters(currentItem.characters ?? null);
  el.seed.value = '';
  updateSeedLock();
  el.negative.value = currentItem.negativePrompt ?? '';
  el.guidance.value = currentItem.guidance ?? '';
  restoreStyle(currentItem.style?.id ?? '', currentItem.style?.name);
  // Images made before LoRAs existed have no list: leave the LoRAs as they are.
  if (currentItem.loras !== undefined) applyLoraSelection(currentItem.loras);
  selectShape(shapeOf(currentItem.width, currentItem.height));
  showSizeHint();
  el.prompt.focus();
}

/** Deletes the shown item, then shows the next older one (or the newer one at the end). */
async function deleteCurrent() {
  if (!currentItem) return;
  const index = currentIndex();
  await History.remove(currentItem.id);
  clearPreview();
  await renderHistory();
  const next = historyItems[index] ?? historyItems[index - 1];
  if (next) showItem(next);
}

/* ------------------------------------------------------------------ */
/* History grid                                                        */
/* ------------------------------------------------------------------ */

/*
 * Each mode has its own History: the grid, swiping and the "3 of 12" counter only cover
 * the items of the mode that is open. historyItems holds those, newest first.
 */
let historyItems = [];
let historyMode = null;     // the mode whose History is on screen
let historyOpened = false;  // set once IndexedDB is open (see init)

/** What each mode's History is called. */
const HISTORY_NAMES = { furry: 'furry images', normal: 'normal images', video: 'videos' };

/**
 * The mode an item belongs to. Items saved before modes existed have none: they were furry
 * images, except FLUX images from fal.ai or RunPod, which are normal ones.
 */
function itemMode(item) {
  if (MODES[item.mode]) return item.mode;
  if (item.kind === 'video') return 'video';
  return [FalProvider.label, RunPodProvider.label].includes(item.provider) ? 'normal' : 'furry';
}

/** After the mode changes, shows that mode's History and its newest item (or nothing). */
async function showModeHistory() {
  const mode = currentMode();
  if (!historyOpened || mode === historyMode) return;
  historyMode = mode;
  if (el.modeNotice.dataset.mode === mode) el.modeNotice.hidden = true; // its news is now on screen
  await renderHistory();
  if (historyMode !== mode) return; // switched again meanwhile: that switch shows its own
  if (historyItems[0]) showItem(historyItems[0]); else clearPreview();
}

/** Something finished for a mode that isn't open: say where it went. */
function announceInOtherMode(item) {
  const mode = itemMode(item);
  el.modeNotice.textContent = `Your new ${MODES[mode].noun} is ready in ${MODES[mode].label}: tap ${MODES[mode].label} above to see it.`;
  el.modeNotice.dataset.mode = mode;
  el.modeNotice.hidden = false;
}

/** "Delete all (N)" in the History heading; hidden when there's nothing to delete. */
function updateClearHistoryButton() {
  delete el.clearHistory.dataset.armed;
  el.clearHistory.hidden = historyItems.length === 0;
  el.clearHistory.textContent = `Delete all (${historyItems.length})`;
}

/**
 * Deletes every saved item of the open mode from this device (the other modes keep theirs).
 * The first tap only asks for confirmation (native confirm() dialogs are clumsy on phones);
 * a second tap within 4 seconds deletes.
 */
async function clearAllHistory() {
  if (!el.clearHistory.dataset.armed) {
    el.clearHistory.dataset.armed = '1';
    const count = historyItems.length;
    el.clearHistory.textContent = count === 1 ? 'Tap again to delete it'
      : `Tap again to delete all ${count} ${HISTORY_NAMES[currentMode()]}`;
    setTimeout(() => { if (el.clearHistory.dataset.armed) updateClearHistoryButton(); }, 4000);
    return;
  }
  await History.removeMany(historyItems.map(item => item.id));
  clearPreview();
  await renderHistory();
}

async function renderHistory() {
  const mode = currentMode();
  const allItems = await History.all();
  if (currentMode() !== mode) return; // the mode changed while reading: a newer render follows
  historyItems = allItems.filter(item => itemMode(item) === mode);
  el.historyTitle.textContent = `${MODES[mode].label} history`;
  el.historyEmpty.textContent = `${capitalize(HISTORY_NAMES[mode])} you make are kept here, on this device.`;
  // Free thumbnails of deleted items.
  for (const [id, url] of thumbUrls) {
    if (!historyItems.some(i => i.id === id)) { URL.revokeObjectURL(url); thumbUrls.delete(id); }
  }
  el.historyEmpty.hidden = historyItems.length > 0;
  updateClearHistoryButton();
  el.historyGrid.replaceChildren(...historyItems.map(item => {
    const isVideo = item.kind === 'video';
    // A video's thumbnail is its still frame; an image is its own thumbnail.
    const thumbBlob = isVideo ? item.posterBlob : item.blob;
    if (!thumbUrls.has(item.id) && thumbBlob) thumbUrls.set(item.id, URL.createObjectURL(thumbBlob));
    const button = document.createElement('button');
    button.type = 'button';
    button.className = isVideo ? 'thumb video' : 'thumb';
    button.dataset.id = item.id;
    button.setAttribute('aria-label', `Show ${isVideo ? 'video' : 'image'}: ${item.prompt}`);
    const thumbSource = thumbUrls.get(item.id) ?? (isVideo ? null : item.remoteUrl);
    if (thumbSource) {
      const img = document.createElement('img');
      img.src = thumbSource;
      img.alt = '';
      img.loading = 'lazy';
      button.append(img);
    }
    return button;
  }));
  updatePaging(); // the counter and the highlighted thumbnail depend on the list
}

/* ------------------------------------------------------------------ */
/* The chosen model, and the Furry / Normal / Video switch             */
/* ------------------------------------------------------------------ */

/**
 * What the chosen model supports and makes:
 *   isCheckpoint, guidance, negative, qualityTags: only the SDXL checkpoints (the furry and
 *     3D animation models) have negative prompts, CFG and quality tags;
 *   mode: 'furry', 'normal' or 'video'; sizes: { square, portrait, landscape } as [w, h];
 *   fixedSteps: true for models whose number of steps can't be changed;
 *   hasSeed: false for models that take no seed (ChatGPT's image models, for one);
 *   loraFamily: which LoRAs it takes (see loras.js), or null for none;
 *   promptLeadIn: text put before the prompt (general models in Furry mode), or '';
 *   promptLeadInForTwo: the same for a picture of two characters;
 *   splitsPicture: true for models that can draw each half from its own prompt (two-characters.js);
 *   drawsProfiles: false for models that ignore requests for a side view (then `name` is set);
 *   threeQuarterTags: tags for a three-quarter view, for checkpoints that need their own, or ''
 *     (see camera-angle.js).
 */
function modelOptions(forSettings = settings) {
  const provider = PROVIDERS[forSettings.provider];
  return {
    isCheckpoint: false, guidance: null, negative: '', qualityTags: '',
    mode: provider.id === 'demo' ? forSettings.demoMode : provider.modes[0],
    sizes: DEFAULT_SIZES,
    fixedSteps: false,
    hasSeed: true,
    loraFamily: null,
    promptLeadIn: '',
    promptLeadInForTwo: '',
    splitsPicture: false,
    drawsProfiles: true,
    threeQuarterTags: '',
    ...provider.modelOptions?.(forSettings),
  };
}

/** modelOptions() of every model Generate will use: one, or in "Every model" mode all of the mode's. */
function optionsInUse() {
  if (!isModalCompareAll(settings)) return [modelOptions()];
  return modalCompareModels(settings).map(model => modelOptions({ ...settings, modalModel: model.id }));
}

/** The mode of the chosen model: what Generate will make now. */
function currentMode() {
  const { mode } = modelOptions();
  return MODES[mode] ? mode : 'furry';
}

/** Whether a provider has what it needs in Settings (a key, an address) to start a GPU. */
const PROVIDER_READY = {
  civitai: s => !!s.civitaiKey.trim(),
  modal: s => !!(s.modalUrl.trim() && s.modalKey.trim()),
  fal: s => !!s.falKey.trim(),
  runpod: s => !!(s.runpodKey.trim() && s.runpodEndpoint.trim()),
  demo: () => true,
};

/** Providers to try for a mode, most preferred first. Demo is only used if already chosen. */
const MODE_PROVIDER_ORDER = ['modal', 'civitai', 'fal', 'runpod'];

/**
 * The provider to use for a mode: the one last used for it, else the current one, else the
 * first that makes it and is set up. If none is set up, the first that makes it (the hint
 * under the switch then says to add it in Settings).
 */
function providerForMode(mode) {
  const candidates = [...new Set([settings.modeProviders[mode], settings.provider, ...MODE_PROVIDER_ORDER])]
    .map(id => PROVIDERS[id])
    .filter(provider => provider?.modes.includes(mode));
  return candidates.find(provider => PROVIDER_READY[provider.id](settings)) ?? candidates[0];
}

/**
 * Switches what Generate makes. Picks the provider for the mode, then (on Modal) the model
 * last chosen in that mode, or "Every model" if that was the last choice.
 */
function switchMode(mode) {
  if (!MODES[mode] || mode === currentMode()) return;
  rememberChoices(); // so switching back returns to the provider and model in use now
  const provider = providerForMode(mode);
  settings.provider = provider.id;
  if (provider.id === 'modal') {
    const pick = settings.modalPicks[mode];
    const models = modalModelsInMode(mode);
    setComparison(pick);
    settings.modalModel = models.some(m => m.id === pick) ? pick : models[0].id;
  } else if (provider.id === 'demo') {
    settings.demoMode = mode;
  }
  rememberChoices();
  updateProviderLine();
}

/** Notes the provider and Modal model now in use for the current mode, and saves settings. */
function rememberChoices() {
  const mode = currentMode();
  settings.modeProviders[mode] = settings.provider;
  if (settings.provider === 'modal') {
    settings.modalPicks[mode] = comparisonPick() || settings.modalModel;
  }
  saveSettings(settings);
}

/** Words on the form that depend on the mode. */
const MODE_FORM_TEXT = {
  furry: { promptLabel: 'Describe the image', placeholder: 'fox, anthro, explorer outfit, jungle ruins, sunbeams' },
  normal: {
    promptLabel: 'Describe the image',
    placeholder: 'A lighthouse on a rocky coast at dusk, waves crashing, warm light in the windows, photo',
  },
  video: {
    promptLabel: 'Describe the video: the scene, what moves, and any sounds',
    placeholder: 'A red fox trots through fresh snow toward the camera, breath steaming, slow tracking shot, birdsong',
  },
};

/*
 * The main page's model switcher. Each provider with a model list, and the setting that
 * holds its choice (the same one the Settings dialog edits). RunPod and Demo have none.
 * Modal lists only the models of the current mode.
 */
const MODEL_CHOICES = {
  civitai: { models: () => CIVITAI_MODELS, settingKey: 'civitaiModel' },
  modal: { models: () => modalModelsInMode(currentMode()), settingKey: 'modalModel' },
  fal: { models: () => FAL_MODELS, settingKey: 'falModel' },
};

/** The switcher's values for "Every model" and, in Furry mode, "Every furry model" (Modal only). */
const EVERY_MODEL = '__every_model__';
const EVERY_FURRY_MODEL = '__every_furry_model__';

/** Which of the two is in use, or '' when a single model is. */
function comparisonPick() {
  if (!isModalCompareAll(settings)) return '';
  return currentMode() === 'furry' && settings.modalCompareFurryOnly ? EVERY_FURRY_MODEL : EVERY_MODEL;
}

/** Turns on the comparison a switcher value stands for; any other value turns comparing off. */
function setComparison(pick) {
  settings.modalCompareAll = pick === EVERY_MODEL || pick === EVERY_FURRY_MODEL;
  settings.modalCompareFurryOnly = pick === EVERY_FURRY_MODEL;
}

/** The switcher's entries for making one image with each of several models. */
function comparisonOptions() {
  const mode = currentMode();
  const { noun, nouns } = MODES[mode];
  const count = furryOnly => modalCompareModels({ ...settings, modalCompareFurryOnly: furryOnly }).length;
  if (mode !== 'furry') return [new Option(`Every model (one ${noun} each, ${count(false)} ${nouns})`, EVERY_MODEL)];
  return [
    new Option(`Every furry model (one ${noun} each, ${count(true)} ${nouns})`, EVERY_FURRY_MODEL),
    new Option(`Every model, general ones too (${count(false)} ${nouns})`, EVERY_MODEL),
  ];
}

/**
 * Providers whose models share one menu in a mode, so picking a model also picks its provider:
 * in Normal mode, Modal and fal.ai run different models, and either may be wanted next. (In
 * Furry mode, Modal and Civitai run the same models, so only the provider in use is listed.)
 */
const SHARED_MENU_PROVIDERS = { normal: ['modal', 'fal'] };

/** The providers to list after the current one in the switcher. */
function otherMenuProviders() {
  const shared = SHARED_MENU_PROVIDERS[currentMode()] ?? [];
  return shared.includes(settings.provider) ? shared.filter(id => id !== settings.provider) : [];
}

/** Fills the switcher for the current provider and selects the saved model. */
function updateModelSwitcher() {
  const choice = MODEL_CHOICES[settings.provider];
  el.modelRow.hidden = !choice;
  if (!choice) return;
  el.modelLabel.textContent = `Model (${PROVIDERS[settings.provider].label})`;
  el.modelSelect.replaceChildren(...groupedOptions(choice.models(), model =>
    // The Settings label says "set below"; here the link lives in Settings.
    new Option(model.id === 'custom' ? 'Other Civitai model (link in Settings)' : model.label, model.id)));
  if (settings.provider === 'modal') el.modelSelect.append(...comparisonOptions());
  for (const providerId of otherMenuProviders()) {
    const { label } = PROVIDERS[providerId];
    el.modelSelect.append(...groupedOptions(MODEL_CHOICES[providerId].models(), model => {
      const option = new Option(model.label, `${providerId}:${model.id}`);
      option.dataset.provider = providerId; // read by switchModel()
      option.dataset.model = model.id;
      return option;
    }, name => `On ${label}: ${name}`));
  }
  el.modelSelect.value = comparisonPick() || settings[choice.settingKey];
  if (el.modelSelect.selectedIndex < 0) el.modelSelect.selectedIndex = 0; // saved id no longer listed
}

/**
 * Menu entries for a list of models: plain options, or one <optgroup> per `group` when the
 * list mixes groups (Furry mode on Modal: furry models, then general models made furry).
 * `optionFor` makes a model's <option>; `titleFor` turns a group's name into its title.
 */
function groupedOptions(models, optionFor, titleFor = name => name) {
  const groups = new Map(); // group name -> its options, in list order
  for (const model of models) {
    const name = model.group ?? '';
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(optionFor(model));
  }
  if (groups.size <= 1) return [...groups.values()].flat();
  return [...groups].map(([name, options]) => {
    const group = document.createElement('optgroup');
    group.label = titleFor(name);
    group.append(...options);
    return group;
  });
}

/** Saves the model picked on the main page. */
function switchModel() {
  if (!MODEL_CHOICES[settings.provider]) return;
  const picked = el.modelSelect.selectedOptions[0];
  if (picked.dataset.provider) settings.provider = picked.dataset.provider; // a model of another provider
  if (settings.provider === 'modal') setComparison(picked.value);
  if (!comparisonPick()) { // when comparing, the single-model choice is kept for afterwards
    settings[MODEL_CHOICES[settings.provider].settingKey] = picked.dataset.model ?? picked.value;
  }
  rememberChoices();
  updateProviderLine();
  // "Other Civitai model" needs a link: open Settings if there isn't one yet.
  if (picked.value === 'custom' && !settings.civitaiCustomModel) openSettings();
}

/** Refreshes everything on the main page that depends on the provider, mode and model. */
function updateProviderLine() {
  const provider = PROVIDERS[settings.provider];
  const options = modelOptions();
  const mode = currentMode();

  // The mode switch, and a note when the provider for it still needs setting up.
  const modeInput = el.modeChips.querySelector(`input[value="${mode}"]`);
  if (modeInput) modeInput.checked = true;
  el.modeHint.hidden = PROVIDER_READY[provider.id](settings);
  el.modeHint.textContent = `${MODES[mode].label} mode runs on ${provider.label}: `
    + 'add its details in Settings (the gear, top right) first.';
  refreshTwoCharacters({ shown: mode === 'furry', blends: options.isCheckpoint && !options.splitsPicture });
  showPromptLabel();

  showModeHistory(); // when the mode changed: that mode's History and newest item
  updateModelSwitcher(); // keeps the main page's switcher in step with Settings
  showImageCount(settings.imageCount ?? 1); // the count chips hide in "Every model" mode
  showSizeHint();
  el.providerLine.textContent = `Using ${provider.describe(settings)}`;
  el.steps.placeholder = String(provider.defaultSteps(settings) ?? '');
  // Each Advanced field shows when at least one model in use has it.
  const inUse = optionsInUse();
  const usesCheckpoint = inUse.some(model => model.isCheckpoint);
  el.stepsField.hidden = inUse.every(model => model.fixedSteps);
  el.seedField.hidden = !options.hasSeed;
  updateSeedLock();
  el.checkpointOnly.forEach(row => { row.hidden = !usesCheckpoint; });
  // ChatGPT's image models have none of them.
  el.advanced.hidden = el.stepsField.hidden && el.seedField.hidden && !usesCheckpoint;

  el.guidance.placeholder = options.guidance != null ? String(options.guidance) : '';
  el.negative.placeholder = options.negative ? `Default: ${options.negative}` : 'Things to keep out of the image';
  if (isModalCompareAll(settings)) {
    // Each model uses its own defaults; whatever is typed here applies to all of them.
    el.negative.placeholder = "Default: each model's own negative prompt";
    el.guidance.placeholder = "each model's own";
  }
  showLeadInHint();
  showAngleHint();
  el.qualityTagsText.textContent = isModalCompareAll(settings)
    ? "Each model's own recommended quality tags."
    : options.qualityTags || 'This model has no quality tags set.';
  el.useQualityTags.disabled = !inUse.some(model => model.qualityTags);
  refreshLoras(); // the LoRAs box shows only for models that take LoRAs
}

/**
 * Says under the prompt what the app adds to it for camera angles and for framing two characters,
 * and in the two characters' box whether their pose needs the other placement and who does what.
 */
function showAngleHint() {
  const hints = [angleHintText(), framingHintText()].filter(Boolean);
  el.angleHint.hidden = hints.length === 0;
  el.angleHint.textContent = hints.join(' ');
  showPlacementHint(el.prompt.value);
  showRolesHint(el.prompt.value, { shown: optionsInUse().some(model => model.splitsPicture) });
}

/** With two heads at very different heights (one is kneeling, say): how the picture is framed. */
function framingHintText() {
  const characters = charactersInUse();
  if (!characters || !optionsInUse().some(model => model.isCheckpoint)) return '';
  // Judged as twoCharacterPrompt does: on Modal, what the scene says of one counts as that one's pose.
  const split = splitScene(el.prompt.value, characters);
  const isWide = model => (model.splitsPicture
    ? needsWideFraming(split.scene, split.characters)
    : needsWideFraming(el.prompt.value, characters));
  if (!optionsInUse().filter(model => model.isCheckpoint).some(isWide)) return '';
  return 'One head is probably lower than the other, so the picture shows both from head to feet. '
    + 'To choose yourself, write "close-up" or "upper body" in the scene.';
}

/**
 * When the prompt asks for a camera angle the app helps with: that wording for it is added
 * (camera-angle.js), or, for a profile from models that never draw one, what to use instead.
 */
function angleHintText() {
  const inUse = optionsInUse();
  // With two characters, an angle in one's own description counts where each has their own side.
  const { left = '', right = '' } = charactersInUse() ?? {};
  const texts = [el.prompt.value, ...(inUse.some(model => model.splitsPicture) ? [left, right] : [])];
  const angles = [...new Set(texts.flatMap(text => inUse.flatMap(model => cameraAnglesFor(text, model))))];
  if (!angles.length) return '';

  const [first, ...others] = angles.map(angle => angle.name);
  const names = [first, ...others.map(name => name.toLowerCase())].join(' and ');
  const added = `${names}: extra wording is added so the model follows it.`;
  const unable = angles.some(angle => angle.id === 'profile')
    ? inUse.filter(model => !model.drawsProfiles).map(model => model.name)
    : [];
  if (!unable.length) return added;
  if (isModalCompareAll(settings)) return `${added} ${unable.join(' and ')} will probably ignore the profile.`;
  return `${unable[0]} hardly ever draws a true profile, whatever the wording. `
    + 'For a 3D look in profile, use TUNIX 3D Pony, or a general model with the "3D animation" style.';
}

/** The prompt box's label and example: with two characters, it holds the scene they share. */
function showPromptLabel() {
  const { promptLabel, placeholder } = charactersInUse()
    ? { promptLabel: 'Describe the scene: where, and what they do together', placeholder: 'dancing together, ballroom, chandelier, evening' }
    : MODE_FORM_TEXT[currentMode()];
  el.promptLabel.textContent = promptLabel;
  el.prompt.placeholder = placeholder;
}

/** Says what a general model in Furry mode adds to the prompt, so the result isn't a mystery. */
function showLeadInHint() {
  const leadIn = optionsInUse().map(model => model.promptLeadIn).find(Boolean);
  el.leadInHint.hidden = !leadIn;
  if (!leadIn) return;
  // Kept short, above the prompt: the first words of the lead-in, the rest in the README.
  const opening = leadIn.split(', ').slice(0, 2).join(', ');
  el.leadInHint.textContent = isModalCompareAll(settings)
    ? `For the general models, "${opening}…" is added before your prompt. Pick a look under Style.`
    : `General model: "${opening}…" is added before your prompt. Pick a look under Style.`;
  el.leadInHint.title = leadIn; // the whole lead-in, for a long press or hover
}

/**
 * The LoRA families of the model(s) Generate will use: one model's, or in "Every model" mode
 * those of each Modal model of the mode. Empty when none takes LoRAs (the box then hides).
 */
function loraFamiliesInUse() {
  return [...new Set(optionsInUse().map(model => model.loraFamily).filter(Boolean))];
}

/** A LoRA's trigger word, tapped: added to the end of the prompt unless it's already in it. */
function addWordToPrompt(word) {
  const prompt = el.prompt.value.trim();
  if (prompt.toLowerCase().includes(word.toLowerCase())) return;
  el.prompt.value = prompt ? `${prompt}, ${word}` : word;
  el.prompt.dispatchEvent(new Event('input')); // anything watching the prompt sees the change
}

/* ------------------------------------------------------------------ */
/* Settings dialog                                                     */
/* ------------------------------------------------------------------ */

function showProviderFields(providerId) {
  document.querySelectorAll('[data-provider]').forEach(section => {
    section.hidden = section.dataset.provider !== providerId;
  });
}

function openSettings() {
  el.sProvider.value = settings.provider;
  el.sFalKey.value = settings.falKey;
  el.sFalModel.value = falModelFor(settings).id;
  el.sGptQuality.value = gptQualityFor(settings).id;
  el.sCivitaiKey.value = settings.civitaiKey;
  el.sCivitaiModel.value = civitaiModelFor(settings).id;
  el.sCivitaiCustom.value = settings.civitaiCustomModel;
  el.sModalUrl.value = settings.modalUrl;
  el.sModalKey.value = settings.modalKey;
  el.sModalModel.value = modalModelFor(settings).id;
  el.sSafety.checked = settings.safetyFilter !== false;
  showCustomModelField();
  el.sRunpodKey.value = settings.runpodKey;
  el.sRunpodEndpoint.value = settings.runpodEndpoint;
  el.sRunpodTemplate.value = settings.runpodTemplate;
  showProviderFields(settings.provider);
  el.dialog.showModal();
}

function saveSettingsFromDialog(event) {
  event.preventDefault();
  const template = el.sRunpodTemplate.value.trim() || RUNPOD_DEFAULT_TEMPLATE;
  if (el.sProvider.value === 'runpod') {
    try { JSON.parse(template); } catch {
      el.sRunpodTemplate.setCustomValidity('This must be valid JSON.');
      el.sRunpodTemplate.reportValidity();
      return;
    }
  }
  settings = {
    ...settings, // keep values set outside this dialog, such as the image count
    provider: el.sProvider.value,
    falKey: el.sFalKey.value.trim(),
    falModel: el.sFalModel.value,
    gptQuality: el.sGptQuality.value,
    civitaiKey: el.sCivitaiKey.value.trim(),
    civitaiModel: el.sCivitaiModel.value,
    civitaiCustomModel: el.sCivitaiCustom.value.trim(),
    modalUrl: el.sModalUrl.value.trim().replace(/\/+$/, ''),
    modalKey: el.sModalKey.value.trim(),
    modalModel: el.sModalModel.value,
    modalCompareAll: el.sModalModel.value === settings.modalModel ? settings.modalCompareAll : false,
    safetyFilter: el.sSafety.checked,
    runpodKey: el.sRunpodKey.value.trim(),
    runpodEndpoint: el.sRunpodEndpoint.value.trim(),
    runpodTemplate: template,
  };
  rememberChoices(); // a model picked here may be of another mode: the main page follows it
  updateProviderLine();
  el.dialog.close();
  hideError();
}

/** Makes a random 32-character key for the Modal service and shows it so it can be copied. */
function generateModalKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  const key = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_');
  el.sModalKey.value = key;
  el.sModalKey.type = 'text';
  document.querySelector('[data-reveal="sModalKey"]').textContent = 'Hide';
  el.modalKeyHint.textContent = 'New key made. Copy it, save it on GitHub as the APP_KEY secret, then tap Save here.';
}

async function copyModalKey() {
  const key = el.sModalKey.value.trim();
  if (!key) { el.modalKeyHint.textContent = 'Generate a key first.'; return; }
  try {
    await navigator.clipboard.writeText(key);
    el.modalKeyHint.textContent = 'Copied. Paste it into GitHub as the APP_KEY secret.';
  } catch {
    // Clipboard blocked: show the key and select it so it can be copied by hand.
    el.sModalKey.type = 'text';
    el.sModalKey.select();
    el.modalKeyHint.textContent = 'Couldn\'t copy automatically. The key is selected: copy it by hand.';
  }
}

/** The custom-checkpoint link field only matters when that model is chosen. */
function showCustomModelField() {
  el.sCivitaiCustomRow.hidden = el.sCivitaiModel.value !== 'custom';
}

/** Fills the model lists from providers.js so there is one source of truth. */
function populateModelList() {
  el.sFalModel.replaceChildren(...groupedOptions(FAL_MODELS, model => new Option(model.label, model.id)));
  el.sGptQuality.replaceChildren(...GPT_QUALITIES.map(quality => new Option(quality.label, quality.id)));
  el.sCivitaiModel.replaceChildren(...CIVITAI_MODELS.map(model => new Option(model.label, model.id)));
  // Modal's models, grouped by mode.
  el.sModalModel.replaceChildren(...Object.entries(MODES).map(([mode, { label }]) => {
    const group = document.createElement('optgroup');
    group.label = label;
    group.append(...modalModelsInMode(mode).map(model => new Option(model.label, model.id)));
    return group;
  }));
}

/* ------------------------------------------------------------------ */
/* Wiring                                                              */
/* ------------------------------------------------------------------ */

function bindEvents() {
  // Size the preview to the real image or video, in case the provider returned a different shape.
  el.image.addEventListener('load', () => {
    if (el.image.naturalWidth) el.stage.style.aspectRatio = `${el.image.naturalWidth} / ${el.image.naturalHeight}`;
  });
  el.video.addEventListener('loadedmetadata', () => {
    if (el.video.videoWidth) el.stage.style.aspectRatio = `${el.video.videoWidth} / ${el.video.videoHeight}`;
  });
  el.video.addEventListener('play', updateVideoButtons);
  el.video.addEventListener('pause', updateVideoButtons);
  el.play.addEventListener('click', togglePlay);
  el.sound.addEventListener('click', toggleSound);

  // Furry / Normal / Video.
  el.modeChips.addEventListener('change', event => switchMode(event.target.value));
  document.querySelectorAll('input[name="size"]').forEach(input => input.addEventListener('change', showSizeHint));

  el.form.addEventListener('submit', event => { event.preventDefault(); startGeneration(); });
  el.cancel.addEventListener('click', cancelGeneration);
  el.save.addEventListener('click', saveCurrent);
  el.reuse.addEventListener('click', reuseCurrent);
  el.captionToggle.addEventListener('click', toggleCaption);
  // A turned phone has room for more of the prompt: check again whether "More" is needed.
  addEventListener('resize', () => {
    if (currentItem && el.caption.classList.contains('collapsed')) collapseCaption();
  });
  el.remove.addEventListener('click', deleteCurrent);

  // Paging: swipe the image or video, tap the arrows, or use the arrow keys.
  attachSwipe(el.stage, el.media, {
    canSwipe: () => !activeRun && !!currentItem,
    hasPage: step => !!pageAt(step),
    turnPage: showPage,
  });
  el.older.addEventListener('click', () => showPage(-1));
  el.newer.addEventListener('click', () => showPage(1));
  document.addEventListener('keydown', event => {
    if (activeRun || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.target.closest('input, textarea, select, dialog[open]')) return; // typing
    if (event.key === 'ArrowLeft') showPage(-1);      // older
    else if (event.key === 'ArrowRight') showPage(1); // newer
  });

  el.historyGrid.addEventListener('click', event => {
    const button = event.target.closest('.thumb');
    const item = button && historyItems.find(i => i.id === button.dataset.id);
    if (!item) return;
    showItem(item);
    el.stage.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  el.settingsBtn.addEventListener('click', openSettings);
  el.closeSettings.addEventListener('click', () => el.dialog.close());
  el.settingsForm.addEventListener('submit', saveSettingsFromDialog);
  el.sProvider.addEventListener('change', () => showProviderFields(el.sProvider.value));
  el.sCivitaiModel.addEventListener('change', showCustomModelField);
  el.genModalKey.addEventListener('click', generateModalKey);
  el.copyModalKey.addEventListener('click', copyModalKey);
  el.sRunpodTemplate.addEventListener('input', () => el.sRunpodTemplate.setCustomValidity(''));
  el.resetTemplate.addEventListener('click', () => { el.sRunpodTemplate.value = RUNPOD_DEFAULT_TEMPLATE; });
  el.clearHistory.addEventListener('click', clearAllHistory);
  el.modelSelect.addEventListener('change', switchModel);
  el.prompt.addEventListener('input', showAngleHint);
  el.seed.addEventListener('input', updateSeedLock);
  el.randomSeed.addEventListener('click', () => { el.seed.value = ''; updateSeedLock(); });
  document.querySelectorAll('input[name="count"]').forEach(input => {
    input.addEventListener('change', () => {
      settings.imageCount = selectedCount();
      saveSettings(settings);
      showImageCount(settings.imageCount);
    });
  });

  // Show/hide buttons for the API key fields.
  document.querySelectorAll('[data-reveal]').forEach(button => {
    button.addEventListener('click', () => {
      const input = $(button.dataset.reveal);
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      button.textContent = show ? 'Hide' : 'Show';
    });
  });

  // Ctrl/Cmd+Enter in the prompt starts a generation (handy on tablets with keyboards).
  el.prompt.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) el.form.requestSubmit();
  });
}

async function init() {
  populateModelList();
  bindEvents();
  initSavedPrompts({ readForm: readPromptForm, fillForm: fillPromptForm });
  initTwoCharacters({
    saved: settings.twoCharacters,
    onChange: twoCharacters => {
      settings.twoCharacters = twoCharacters;
      saveSettings(settings);
      showPromptLabel();
      showAngleHint();
    },
  });
  initStyles({
    selectedId: settings.styleId,
    onSelect: styleId => { settings.styleId = styleId; saveSettings(settings); },
  });
  initLoras({
    families: loraFamiliesInUse,
    apiKey: () => settings.civitaiKey ?? '',
    onTriggerWord: addWordToPrompt,
  });
  updateProviderLine();
  showImageCount(settings.imageCount ?? 1);
  updateSeedLock(); // the browser may restore a typed seed after a reload
  showAngleHint(); // likewise a typed prompt
  await History.open();
  historyOpened = true;
  await showModeHistory(); // the open mode's History, newest item on screen

  // Finish any image that was still being made when the app was last closed.
  resumePendingJob();
  // ...or that was waiting for the connection to come back.
  addEventListener('online', resumePendingJob);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) resumePendingJob(); });

  // First visit without a key: open Settings so the user knows where to start.
  let firstVisit = true;
  try { firstVisit = !localStorage.getItem(SETTINGS_KEY); } catch { /* storage blocked */ }
  if (firstVisit) openSettings();

  // Offline support + "Add to Home Screen" install. Service workers need https (or localhost).
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('sw.js').catch(err => console.warn('Service worker not registered', err));
  }
}

init();
