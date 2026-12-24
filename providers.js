/*
 * providers.js — talks to the GPU cloud providers.
 *
 * Every provider exposes the same shape so app.js doesn't care which one is in use:
 *
 *   {
 *     id, label,
 *     describe(settings)      -> short text shown under the Generate button
 *     defaultSteps(settings)  -> steps used when the Steps box is blank
 *     submit(job, settings, signal)            -> Promise<ticket>
 *     wait(ticket, settings, onStatus, signal) -> Promise<{ imageUrl?, imageBlob?, seed?, noSeed?, model }>
 *                                                 (noSeed: the model has no seeds, so there is none to show)
 *     cancel(ticket, settings)                 -> asks the provider to stop the job (best effort)
 *   }
 *
 *   job      = { prompt, negativePrompt, guidance, width, height, steps, seed }
 *   ticket   = plain JSON saying where to find the job at the provider. app.js saves it on the
 *              phone, so if the browser is closed mid-job, wait() can pick it up again later.
 *              It never contains API keys; those are read from settings each time.
 *   onStatus = (stage, message) => void, where stage is "queue" (waiting for / booting a GPU)
 *              or "running" (the GPU is generating)
 *   signal   = AbortSignal; aborting stops waiting (it does not cancel the job; cancel() does)
 */
'use strict';

/* ------------------------------------------------------------------ */
/* Shared helpers                                                      */
/* ------------------------------------------------------------------ */

/**
 * An error whose message is safe and helpful to show to the user as-is.
 * `retryable` marks temporary trouble (no connection, server hiccup) where trying again
 * later may work, as opposed to a final answer like a rejected key or a failed job.
 */
class ProviderError extends Error {
  constructor(message, { retryable = false } = {}) {
    super(message);
    this.retryable = retryable;
  }
}

/** Polling settings: start fast, slow down, give up after 20 minutes. */
const POLL_START_MS = 1000;
const POLL_MAX_MS = 3000;
// Long, because the first run of a big checkpoint makes the GPU download it (several GB).
const POLL_TIMEOUT_MS = 20 * 60 * 1000;

/** setTimeout as a promise that rejects straight away when the signal aborts. */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    }, { once: true });
  });
}

/**
 * fetch() + JSON parsing with errors turned into readable ProviderErrors.
 * `label` is the provider name used in messages ("fal.ai", "RunPod").
 */
async function requestJson(url, options, label) {
  let response;
  try {
    response = await fetch(url, options);
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    // A TypeError here means the request never got an answer: offline, or the phone
    // suspended the page (iPhones do this when you switch apps).
    throw new ProviderError(`Couldn't reach ${label}. Check your internet connection.`, { retryable: true });
  }

  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* not JSON; keep the raw text */ }

  if (!response.ok) {
    // fal.ai answers 403, not 402, when an account runs out ("Reason: Exhausted balance").
    if (response.status === 403 && /balance/i.test(text)) {
      throw new ProviderError(`${label} says your account is out of credit (HTTP 403). Add funds on their website.`);
    }
    if (response.status === 401 || response.status === 403) {
      throw new ProviderError(`${label} rejected your API key (HTTP ${response.status}). Check it in Settings.`);
    }
    if (response.status === 402) {
      throw new ProviderError(`${label} says your account is out of credit (HTTP 402). Add funds on their website.`);
    }
    const detail = validationMessages(body?.detail) ?? body?.detail ?? body?.error ?? body?.message
      ?? (body?.errors ? JSON.stringify(body.errors) : null) ?? body?.title ?? text.slice(0, 300);
    const detailText = typeof detail === 'string' ? detail : JSON.stringify(detail);
    // Rate limits and server errors are usually temporary.
    const retryable = response.status === 429 || response.status >= 500;
    throw new ProviderError(`${label} error (HTTP ${response.status}): ${detailText || 'no details given'}`, { retryable });
  }
  return body;
}

/** The messages of a [{ loc, msg, type }] error list, as fal.ai and Modal send them; null for anything else. */
function validationMessages(detail) {
  if (!Array.isArray(detail)) return null;
  const messages = detail.map(problem => problem?.msg).filter(Boolean);
  return messages.length ? messages.join(' ') : null;
}

/**
 * Calls `check()` repeatedly until it returns a truthy value, which is returned.
 * Waits a little longer between each attempt, up to POLL_MAX_MS.
 * Temporary failures (see ProviderError.retryable) don't stop it: the job is still running at
 * the provider, so it reports them through `onTrouble` and keeps trying until the time limit.
 */
async function pollUntil(check, signal, onTrouble = () => {}) {
  const startedAt = Date.now();
  let delay = POLL_START_MS;
  while (Date.now() - startedAt < POLL_TIMEOUT_MS) {
    try {
      const result = await check();
      if (result) return result;
    } catch (err) {
      if (!err.retryable) throw err;
      onTrouble(err);
    }
    await sleep(delay, signal);
    delay = Math.min(delay * 1.3, POLL_MAX_MS);
  }
  // Retryable: the job may still finish at the provider, so the app keeps it to check again later.
  throw new ProviderError('No result after 20 minutes of checking. The provider may be busy.', { retryable: true });
}

/** Runs `request()` once, retrying temporary failures for up to a few minutes. */
function withRetries(request, signal, onTrouble) {
  return pollUntil(async () => ({ value: await request() }), signal, onTrouble).then(r => r.value);
}

/** Status text for temporary connection trouble while a job keeps running remotely. */
function troubleReporter(onStatus, stage) {
  return err => onStatus(stage, `${err.message} Still trying: your image keeps generating meanwhile.`);
}

/** Guesses an image MIME type from the first characters of a base64 string. */
function mimeFromBase64(b64) {
  if (b64.startsWith('/9j/')) return 'image/jpeg';
  if (b64.startsWith('iVBOR')) return 'image/png';
  if (b64.startsWith('UklGR')) return 'image/webp';
  if (b64.startsWith('R0lGOD')) return 'image/gif';
  return null;
}

/**
 * Digs through any JSON a GPU worker returned and finds the image in it.
 * Different workers return very different shapes, for example:
 *   { image_url: "https://..." }
 *   { images: [{ url: "https://..." }] }
 *   { images: [{ type: "base64", data: "iVBOR..." }] }
 *   "data:image/png;base64,..."
 * Returns a URL (https: or data:) or null. Prefers obvious images over plain links.
 */
function findImageInOutput(output) {
  const links = []; // plain https links that might be images, used only as a fallback

  function visit(value) {
    if (typeof value === 'string') {
      const s = value.trim();
      if (s.startsWith('data:image/')) return s;
      if (/^https?:\/\//i.test(s)) {
        if (/\.(png|jpe?g|webp|gif)(\?|#|$)/i.test(s)) return s;
        links.push(s);
        return null;
      }
      // Bare base64 image data (long, no spaces, recognised header).
      if (s.length > 200 && /^[A-Za-z0-9+/=\s]+$/.test(s.slice(0, 200))) {
        const mime = mimeFromBase64(s);
        if (mime) return `data:${mime};base64,${s.replace(/\s/g, '')}`;
      }
      return null;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = visit(item);
        if (found) return found;
      }
      return null;
    }
    if (value && typeof value === 'object') {
      for (const item of Object.values(value)) {
        const found = visit(item);
        if (found) return found;
      }
    }
    return null;
  }

  return visit(output) ?? links[0] ?? null;
}

/**
 * Builds a RunPod request body from the user's JSON template.
 *   - A string that is exactly "{width}", "{height}", "{steps}" or "{seed}" becomes that number.
 *   - "{prompt}" anywhere inside a string is replaced with the prompt text.
 * Working on parsed JSON (not raw text) means quotes in the prompt can't break the request.
 */
function fillTemplate(templateText, job) {
  let template;
  try {
    template = JSON.parse(templateText);
  } catch {
    throw new ProviderError('The RunPod input template in Settings is not valid JSON.');
  }
  const numbers = { '{width}': job.width, '{height}': job.height, '{steps}': job.steps, '{seed}': job.seed };

  function fill(value) {
    if (typeof value === 'string') {
      if (value in numbers) return numbers[value];
      return value.split('{prompt}').join(job.prompt);
    }
    if (Array.isArray(value)) return value.map(fill);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v)]));
    }
    return value;
  }
  return fill(template);
}

/** Turns base64 text into a Blob of the given type (for files sent inside JSON). */
function base64ToBlob(b64, type) {
  const bytes = Uint8Array.from(atob(b64), ch => ch.charCodeAt(0));
  return new Blob([bytes], { type });
}

/* ------------------------------------------------------------------ */
/* Modes and sizes, shared by all providers                            */
/* ------------------------------------------------------------------ */

/**
 * The three kinds of thing the app makes (the switch above the model menu). Each model has a
 * `mode`; each provider lists the modes it offers in `modes`.
 */
const MODES = {
  furry: { label: 'Furry', noun: 'image', nouns: 'images' },
  normal: { label: 'Normal', noun: 'image', nouns: 'images' },
  video: { label: 'Video', noun: 'video', nouns: 'videos' },
};

/**
 * Width and height for each Shape chip. A model lists its own `sizes` when it is made for
 * other sizes (Qwen-Image draws at about 2048 pixels; video models at about 540p).
 */
const DEFAULT_SIZES = { square: [1024, 1024], portrait: [768, 1344], landscape: [1344, 768] };
const QWEN_SIZES = { square: [2048, 2048], portrait: [1536, 2752], landscape: [2752, 1536] };
const GPT_IMAGE_SIZES = { square: [1024, 1024], portrait: [1024, 1536], landscape: [1536, 1024] };
const NANO_BANANA_SIZES = { square: [1024, 1024], portrait: [756, 1344], landscape: [1344, 756] };
const SEEDREAM_SIZES = { square: [1536, 1536], portrait: [1216, 2128], landscape: [2128, 1216] };
const LTX_SIZES = { square: [704, 704], portrait: [544, 960], landscape: [960, 544] };
const KANDINSKY_SIZES = { square: [640, 640], portrait: [480, 864], landscape: [864, 480] };

/** The Shape chip closest to a width and height. */
function shapeOf(width, height) {
  if (width > height * 1.1) return 'landscape';
  if (height > width * 1.1) return 'portrait';
  return 'square';
}

/* ------------------------------------------------------------------ */
/* fal.ai — hosted models, pay per image. Docs: https://docs.fal.ai    */
/* ChatGPT's image models and others at that level, which can't be    */
/* downloaded to run on Modal, plus FLUX.1. (fal retired its endpoint */
/* for custom checkpoints in late 2026, so furry models run on        */
/* Civitai or Modal instead.)                                         */
/* ------------------------------------------------------------------ */

/*
 * Each family of models on fal takes different input, so each has a function that turns a job
 * into its request body. Checked against the "llms.txt" page of each model on fal.ai.
 */

/** FLUX.1: the only fal models here with steps, a seed and fal's own safety checker. */
function fluxInput(job, settings) {
  return {
    prompt: job.prompt,
    image_size: { width: job.width, height: job.height },
    num_inference_steps: job.steps,
    seed: job.seed,
    num_images: 1,
    enable_safety_checker: settings.safetyFilter !== false,
  };
}

/** OpenAI's models: `quality` decides both the detail and the price. */
function gptImageInput(job, settings) {
  return {
    prompt: job.prompt,
    image_size: { width: job.width, height: job.height },
    quality: gptQualityFor(settings).id,
    num_images: 1,
    output_format: 'jpeg',
    output_compression: 95,
  };
}

/** Google's Nano Banana takes a shape rather than a size; 1K is about a megapixel. */
function nanoBananaInput(job) {
  const shape = shapeOf(job.width, job.height);
  return {
    prompt: job.prompt,
    aspect_ratio: { square: '1:1', portrait: '9:16', landscape: '16:9' }[shape],
    resolution: '1K',
    seed: job.seed,
    num_images: 1,
    output_format: 'jpeg',
  };
}

function seedreamInput(job) {
  return {
    prompt: job.prompt,
    image_size: { width: job.width, height: job.height },
    num_images: 1,
    output_format: 'jpeg',
  };
}

/** Quality levels of ChatGPT's image models, with fal's price for a 1024x1024 image. */
const GPT_QUALITIES = [
  { id: 'low', label: 'Low: about 0.6¢ an image' },
  { id: 'medium', label: 'Medium: about 1.3¢ an image' },
  { id: 'high', label: 'High: about 5¢ an image' },
  { id: 'max', label: 'Max: about 21¢ an image' },
];

function gptQualityFor(settings) {
  return GPT_QUALITIES.find(q => q.id === settings.gptQuality) ?? GPT_QUALITIES.find(q => q.id === 'high');
}

/*
 * `hasSeed: false` marks models that make a different image every time and take no seed.
 * The app's safety filter setting is only sent to FLUX.1: the other makers always check
 * prompts and images themselves.
 */
const GPT_IMAGE = {
  group: "ChatGPT's image models (OpenAI)",
  input: gptImageInput, sizes: GPT_IMAGE_SIZES, steps: null, hasSeed: false,
};
const OTHER_TOP_MODEL = { group: 'Others at that level', steps: null };
const FLUX_1 = { group: 'FLUX.1', input: fluxInput, sizes: DEFAULT_SIZES };

const FAL_MODELS = [
  { ...GPT_IMAGE, id: 'openai/gpt-image-2.5/flare/text-to-image', label: 'GPT Image 2.5 Flare: ChatGPT 2.5', shortName: 'GPT Image 2.5 Flare' },
  { ...GPT_IMAGE, id: 'openai/gpt-image-2.5/sunburst/text-to-image', label: 'GPT Image 2.5 Sunburst: finer', shortName: 'GPT Image 2.5 Sunburst' },
  { ...GPT_IMAGE, id: 'openai/gpt-image-2.6/flare/text-to-image', label: 'GPT Image 2.6 Flare: newer', shortName: 'GPT Image 2.6 Flare' },
  { ...GPT_IMAGE, id: 'openai/gpt-image-2.6/sunburst/text-to-image', label: 'GPT Image 2.6 Sunburst: finer', shortName: 'GPT Image 2.6 Sunburst' },
  {
    ...OTHER_TOP_MODEL, id: 'google/nano-banana-3', label: 'Nano Banana 3 (Google): about 5¢', shortName: 'Nano Banana 3',
    input: nanoBananaInput, sizes: NANO_BANANA_SIZES,
  },
  {
    ...OTHER_TOP_MODEL, id: 'bytedance/seedream/v5.5/text-to-image', label: 'Seedream 5.5 (ByteDance): 3¢', shortName: 'Seedream 5.5',
    input: seedreamInput, sizes: SEEDREAM_SIZES, hasSeed: false,
  },
  { ...FLUX_1, id: 'fal-ai/flux/schnell', label: 'FLUX.1 [schnell]: fast, under 1¢', shortName: 'FLUX.1 schnell', steps: 4 },
  { ...FLUX_1, id: 'fal-ai/flux/dev', label: 'FLUX.1 [dev]: general purpose, higher quality', shortName: 'FLUX.1 dev', steps: 28 },
].map(model => ({ mode: 'normal', hasSeed: true, ...model }));

/** The chosen model's settings (falls back to the first model if the saved one was removed). */
function falModelFor(settings) {
  return FAL_MODELS.find(m => m.id === settings.falModel) ?? FAL_MODELS[0];
}

const FalProvider = {
  id: 'fal',
  label: 'fal.ai',
  modes: ['normal'],

  describe(settings) {
    const model = falModelFor(settings);
    const quality = model.input === gptImageInput ? ` (${gptQualityFor(settings).id} quality)` : '';
    return `fal.ai · ${model.shortName}${quality}`;
  },

  defaultSteps(settings) {
    return falModelFor(settings).steps;
  },

  modelOptions(settings) {
    const model = falModelFor(settings);
    return {
      isCheckpoint: false, guidance: null, negative: '', qualityTags: '',
      mode: 'normal', sizes: model.sizes,
      fixedSteps: model.steps == null, // only FLUX.1 has steps to choose
      hasSeed: model.hasSeed,
    };
  },

  /** fal's auth headers, read from settings each time so keys aren't stored in tickets. */
  headers(settings) {
    const key = settings.falKey.trim();
    if (!key) throw new ProviderError('Add your fal.ai API key in Settings first.');
    return { Authorization: `Key ${key}`, 'Content-Type': 'application/json' };
  },

  /** Puts the job in fal's queue. fal assigns (and if needed boots) a GPU for it. */
  async submit(job, settings, signal) {
    const headers = this.headers(settings);
    const model = falModelFor(settings);
    const submitted = await requestJson(`https://queue.fal.run/${model.id}`, {
      method: 'POST', headers, body: JSON.stringify(model.input(job, settings)), signal,
    }, 'fal.ai');
    const { status_url: statusUrl, response_url: responseUrl, cancel_url: cancelUrl } = submitted ?? {};
    if (!statusUrl || !responseUrl) throw new ProviderError('fal.ai accepted the job but sent back no status link.');
    return { statusUrl, responseUrl, cancelUrl: cancelUrl ?? null, modelName: model.shortName, noSeed: !model.hasSeed };
  },

  /** Polls until the GPU has finished, then fetches the result (a link to the image file). */
  async wait(ticket, settings, onStatus, signal) {
    const headers = this.headers(settings);

    await pollUntil(async () => {
      const status = await requestJson(ticket.statusUrl, { headers, signal }, 'fal.ai');
      switch (status?.status) {
        case 'IN_QUEUE':
          onStatus('queue', status.queue_position > 0
            ? `Waiting for a GPU: ${status.queue_position} ahead of you`
            : 'A GPU is being assigned…');
          return false;
        case 'IN_PROGRESS':
          onStatus('running', 'The GPU is generating your image…');
          return false;
        case 'COMPLETED':
          return true;
        default:
          throw new ProviderError(`fal.ai sent an unexpected status: ${status?.status}`);
      }
    }, signal, troubleReporter(onStatus, 'running'));

    const result = await withRetries(
      () => requestJson(ticket.responseUrl, { headers, signal }, 'fal.ai'),
      signal, troubleReporter(onStatus, 'running'));
    const image = result?.images?.[0];
    if (!image?.url) throw new ProviderError('fal.ai finished but returned no image.');
    if (result.has_nsfw_concepts?.[0]) {
      throw new ProviderError('fal.ai\'s safety filter blocked this image. Reword the prompt, or turn the filter off in Settings.');
    }
    return { imageUrl: image.url, seed: result.seed, noSeed: ticket.noSeed === true, model: ticket.modelName };
  },

  /** Asks fal to drop the job, so you don't pay for an image nobody wants. */
  cancel(ticket, settings) {
    if (!ticket.cancelUrl) return;
    try {
      fetch(ticket.cancelUrl, { method: 'PUT', headers: this.headers(settings) }).catch(() => {});
    } catch { /* no key: nothing to cancel with */ }
  },
};

/* ------------------------------------------------------------------ */
/* Civitai Generator — runs Civitai-hosted models (the furry          */
/* checkpoints) on Civitai's GPUs, paid with Buzz from your account.  */
/* API: https://orchestration.civitai.com/openapi/v2.json             */
/* ------------------------------------------------------------------ */

const CIVITAI_API = 'https://orchestration.civitai.com/v2/consumer';

/**
 * What Stable Diffusion XL checkpoints have in common, on Civitai and on Modal. `isCheckpoint`
 * marks the only models with a negative prompt, CFG and quality tags.
 */
const CHECKPOINT_DEFAULTS = {
  isCheckpoint: true, steps: 28, guidance: 5.5, scheduler: 'eulerA', clipSkip: 2, loraFamily: 'sdxl',
};

/*
 * Models are named by Civitai "AIR" ids: urn:air:<family>:checkpoint:civitai:<modelId>@<versionId>.
 * Defaults follow each model author's recommended settings.
 */
const CIVITAI_MODELS = [
  {
    id: 'lox-furry-land-v5',
    label: "Lox's Furry Land V5",
    // https://civitai.com/models/1977081 by DrLox
    air: 'urn:air:sdxl:checkpoint:civitai:1977081@2820070',
    qualityTags: 'masterpiece, best quality, amazing quality, very aesthetic, absurdres, furry, anthro',
    negative: 'worst_quality, bad_quality, poorly_detailed',
  },
  {
    id: 'nova-furry-xl-v18',
    label: 'Nova Furry XL v18',
    // https://civitai.com/models/503815 by Crody (IL v18.0 A)
    air: 'urn:air:sdxl:checkpoint:civitai:503815@2943166',
    qualityTags: 'masterpiece, best quality, amazing quality, very aesthetic, absurdres, furry, anthro',
    negative: 'worst quality, bad quality, low quality, lowres, bad anatomy, signature, watermark',
  },
  {
    id: 'indigo-furry-mix-xl',
    label: 'Indigo Furry Mix XL',
    // https://civitai.com/models/579632 by indigowing (CkNoob EPS 11)
    air: 'urn:air:sdxl:checkpoint:civitai:579632@2766259',
    qualityTags: 'masterpiece, best quality, newest, absurdres, highres, furry, anthro',
    negative: 'worst quality, old, early, low quality, lowres, signature, username, logo, bad hands, mutated hands',
  },
  {
    id: 'nova-kemono-xl-v8',
    label: 'Nova Kemono XL v8',
    // https://civitai.com/models/1641408 by Crody: 2D/2.5D furry with an eastern look.
    // Settings from the model page: Euler a, 20-50 steps, CFG 3-5.
    air: 'urn:air:sdxl:checkpoint:civitai:1641408@2765021',
    qualityTags: 'masterpiece, best quality, amazing quality, 4k, very aesthetic, high resolution, ultra-detailed, absurdres, newest, furry, anthro',
    negative: 'human, multiple tails, modern, recent, old, oldest, graphic, cartoon, text, painting, crayon, graphite, abstract, glitch, deformed, mutated, ugly, disfigured, long body, lowres, bad anatomy, bad hands, missing fingers, extra digits, fewer digits, cropped, very displeasing, (worst quality, bad quality:1.2), sketch, jpeg artifacts, signature, watermark, username, simple background, conjoined, bad ai-generated',
    guidance: 4.5,
  },
  {
    id: 'nova-animal-xl-v12',
    label: 'Nova Animal XL v12',
    // https://civitai.com/models/784543 by Crody: realistic fur, scales and feathers.
    // Illustrious settings from the model page: Euler a, CFG 3-6.
    air: 'urn:air:sdxl:checkpoint:civitai:784543@2814977',
    qualityTags: 'masterpiece, best quality, amazing quality, very aesthetic, high resolution, ultra-detailed, absurdres, photo, realistic, furry, anthro',
    negative: 'smooth skin, human, multiple tails, 2d, art, old, oldest, cartoon, graphic, text, painting, crayon, graphite, abstract, glitch, deformed, mutated, ugly, disfigured, long body, lowres, bad anatomy, bad hands, missing fingers, extra digits, fewer digits, very displeasing, (worst quality, bad quality:1.2), sketch, jpeg artifacts, signature, watermark, username, simple background, conjoined, bad ai-generated',
    guidance: 4.5,
  },
  {
    id: 'furrytoonmix-xl-v3b',
    label: 'FurryToonMix XL v3B',
    // https://civitai.com/models/97479 by Epitaph: western, cartoon, cute.
    // The page gives no settings, so these are the usual Illustrious ones.
    air: 'urn:air:sdxl:checkpoint:civitai:97479@3209518',
    qualityTags: 'masterpiece, best quality, amazing quality, very aesthetic, absurdres, furry, anthro',
    negative: 'worst quality, bad quality, low quality, lowres, bad anatomy, signature, watermark',
  },
  {
    id: 'custom',
    label: 'Other Civitai model (set below)',
    air: null, // from settings.civitaiCustomModel
    qualityTags: '',
    negative: '',
  },
].map(model => ({
  mode: 'furry', group: 'Furry models', ...CHECKPOINT_DEFAULTS, ...model,
}));

function civitaiModelFor(settings) {
  return CIVITAI_MODELS.find(m => m.id === settings.civitaiModel) ?? CIVITAI_MODELS[0];
}

/**
 * Turns what the user pasted for "Other Civitai model" into an AIR id. Accepts an AIR id, or a
 * model page link that names a version, e.g. https://civitai.com/models/1977081?modelVersionId=2820070
 */
function civitaiAirFor(model, settings) {
  if (model.air) return model.air;
  const text = (settings.civitaiCustomModel ?? '').trim();
  if (/^urn:air:/i.test(text)) return text;
  const match = text.match(/civitai\.com\/models\/(\d+)[^?#]*\?(?:[^#]*&)?modelVersionId=(\d+)/i);
  if (match) return `urn:air:sdxl:checkpoint:civitai:${match[1]}@${match[2]}`;
  throw new ProviderError('For "Other Civitai model", paste a model page link that includes ?modelVersionId= (pick the version on the page first), or an AIR id.');
}

/** Words added to the negative prompt while the safety filter is on (see submit()). */
const SAFE_NEGATIVE = 'nsfw, explicit, suggestive';

/** Explains a withheld image in plain words. */
function civitaiBlockedError(image) {
  const rating = image.nsfwLevel ? ` "${String(image.nsfwLevel).toUpperCase()}"` : '';
  if (image.blockedReason === 'MatureContent') {
    return new ProviderError(
      `Civitai rated this image${rating} (mature) and withheld it, so only a blurred copy exists. `
      + 'Buzz was still charged. Reword the prompt to keep it PG-13 (e.g. describe clothing more modestly). '
      + 'Mature images need yellow Buzz and the safety filter turned off.');
  }
  return new ProviderError(`Civitai withheld this image (${image.blockedReason}).`);
}

const CivitaiProvider = {
  id: 'civitai',
  label: 'Civitai',
  modes: ['furry'],

  describe(settings) {
    const model = civitaiModelFor(settings);
    return `Civitai · ${model.air ? model.label : 'other model'}`;
  },

  defaultSteps(settings) {
    return civitaiModelFor(settings).steps;
  },

  /** These are Stable Diffusion XL checkpoints: they take a negative prompt, CFG and quality tags. */
  modelOptions(settings) {
    const model = civitaiModelFor(settings);
    return {
      isCheckpoint: true, guidance: model.guidance, negative: model.negative, qualityTags: model.qualityTags,
      mode: 'furry', sizes: DEFAULT_SIZES, fixedSteps: false,
      loraFamily: 'sdxl', // every model here is SDXL-based, including "Other Civitai model"
    };
  },

  headers(settings) {
    const key = settings.civitaiKey.trim();
    if (!key) throw new ProviderError('Add your Civitai API key in Settings first.');
    return { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  },

  /** Submits a one-step "textToImage" workflow. Civitai picks a GPU that has the model loaded. */
  async submit(job, settings, signal) {
    const model = civitaiModelFor(settings);
    const body = {
      tags: ['gpu-image-app'],
      // The safety filter asks Civitai to withhold mature results.
      allowMatureContent: settings.safetyFilter === false,
      steps: [{
        $type: 'textToImage',
        name: 'image',
        input: {
          model: civitaiAirFor(model, settings),
          prompt: job.prompt,
          // With the safety filter on, steer the model away from mature results, which
          // Civitai would blur and still charge for.
          negativePrompt: settings.safetyFilter === false
            ? (job.negativePrompt ?? '')
            : [job.negativePrompt, SAFE_NEGATIVE].filter(Boolean).join(', '),
          scheduler: model.scheduler,
          steps: job.steps,
          cfgScale: job.guidance ?? model.guidance,
          width: job.width,
          height: job.height,
          seed: job.seed,
          clipSkip: model.clipSkip,
          outputFormat: 'jpeg', // PNG costs 2 extra Buzz per image
          // Turned-on LoRAs, keyed by their AIR id (see loras.js).
          ...(job.loras?.length
            ? { additionalNetworks: Object.fromEntries(job.loras.map(lora => [lora.air, { strength: lora.strength }])) }
            : {}),
        },
      }],
    };
    const workflow = await requestJson(`${CIVITAI_API}/workflows`, {
      method: 'POST', headers: this.headers(settings), body: JSON.stringify(body), signal,
    }, 'Civitai');
    if (!workflow?.id) throw new ProviderError('Civitai accepted the request but sent back no job ID.');
    return { workflowId: workflow.id, modelName: model.air ? model.label : 'Civitai model' };
  },

  async wait(ticket, settings, onStatus, signal) {
    const headers = this.headers(settings);
    const url = `${CIVITAI_API}/workflows/${encodeURIComponent(ticket.workflowId)}`;

    const workflow = await pollUntil(async () => {
      const wf = await requestJson(url, { headers, signal }, 'Civitai');
      const step = wf?.steps?.[0] ?? {};
      switch (wf?.status) {
        case 'unassigned':
        case 'scheduled': {
          const ahead = step.queuePosition?.precedingJobs;
          onStatus('queue', ahead > 0 ? `Waiting for a GPU: ${ahead} ahead of you` : 'A GPU is being assigned…');
          return null;
        }
        case 'preparing':
          onStatus('queue', 'Civitai is loading the model onto a GPU…');
          return null;
        case 'processing': {
          const pct = step.estimatedProgressRate != null ? ` (${Math.round(step.estimatedProgressRate * 100)}%)` : '';
          onStatus('running', `The GPU is generating your image${pct}…`);
          return null;
        }
        case 'succeeded':
          return wf;
        case 'failed':
        case 'expired':
        case 'canceled':
          throw new ProviderError(`Civitai job ${wf.status}. Unused Buzz is normally refunded.`);
        default:
          throw new ProviderError(`Civitai sent an unexpected status: ${wf?.status}`);
      }
    }, signal, troubleReporter(onStatus, 'running'));

    // Civitai rates each finished image for mature content. Until that check is done, the
    // only link may be a blurred stand-in, so wait for the rating before downloading.
    const image = await this.waitForRating(workflow, url, headers, onStatus, signal);
    if (!image) throw new ProviderError('Civitai finished but returned no image.');
    if (image.blockedReason) throw civitaiBlockedError(image);
    if (!image.url) throw new ProviderError('Civitai finished, but the image isn\'t ready to download yet. Try again shortly.', { retryable: true });
    return { imageUrl: image.url, seed: workflow.steps[0].input?.seed, model: ticket.modelName };
  },

  /** Re-reads the workflow until its image has a content rating (or is blocked), for up to a minute. */
  async waitForRating(workflow, url, headers, onStatus, signal) {
    const imageOf = wf => wf?.steps?.[0]?.output?.images?.[0];
    const isRated = img => !img || img.blockedReason || (img.nsfwLevel && img.nsfwLevel !== 'na');
    let image = imageOf(workflow);
    for (let attempt = 0; attempt < 30 && !isRated(image); attempt++) {
      onStatus('running', 'Civitai is checking the finished image…');
      await sleep(2000, signal);
      try {
        image = imageOf(await requestJson(url, { headers, signal }, 'Civitai'));
      } catch (err) {
        if (!err.retryable) throw err;
      }
    }
    return image;
  },

  /** Cancels the workflow; Civitai refunds Buzz for work that hadn't started. */
  cancel(ticket, settings) {
    try {
      fetch(`${CIVITAI_API}/workflows/${encodeURIComponent(ticket.workflowId)}`, {
        method: 'PUT', headers: this.headers(settings), body: JSON.stringify({ status: 'canceled' }),
      }).catch(() => {});
    } catch { /* no key: nothing to cancel with */ }
  },
};

/* ------------------------------------------------------------------ */
/* Modal — your own GPU service (see modal_service/ in this repo).    */
/* A GPU starts for each request and shuts down soon after; you pay   */
/* Modal per second of GPU time. It runs all three modes.             */
/* ------------------------------------------------------------------ */

/*
 * Normal models on Modal: general-purpose image models from Hugging Face. The ids match
 * HUB_MODELS in modal_service/app.py. These are distilled ("turbo") models with fixed steps
 * and no negative prompt or CFG, except Qwen-Image 2.1, whose steps can be changed.
 */
const MODAL_NORMAL_MODELS = [
  { id: 'qwen-image-2.1-turbo', label: 'Qwen-Image 2.1 Turbo: best all-rounder, fast', shortName: 'Qwen-Image 2.1 Turbo', steps: 8, sizes: QWEN_SIZES },
  { id: 'qwen-image-2.1', label: 'Qwen-Image 2.1: top quality, slower', shortName: 'Qwen-Image 2.1', steps: 40, fixedSteps: false, sizes: QWEN_SIZES },
  { id: 'z-image-turbo', label: 'Z-Image Turbo: photo-real, fast', shortName: 'Z-Image Turbo', steps: 9, loraFamily: 'zimageturbo' },
  { id: 'ernie-image-turbo', label: 'ERNIE-Image Turbo: rich scenes, improves short prompts', shortName: 'ERNIE-Image Turbo', steps: 8 },
  { id: 'flux2-klein-4b', label: 'FLUX.2 [klein] 4B: quickest', shortName: 'FLUX.2 klein 4B', steps: 4, loraFamily: 'flux2-klein-4b' },
].map(model => ({ mode: 'normal', group: 'General models', fixedSteps: true, sizes: DEFAULT_SIZES, ...model }));

/*
 * 3D animation models on Modal, in Normal mode: Stable Diffusion XL checkpoints from Civitai
 * for characters like those in 3D-animated films. The ids match ANIMATION_CHECKPOINTS in
 * modal_service/app.py. Like the furry checkpoints, they work best with short descriptions or
 * tags, and take SDXL LoRAs. The general models with the "3D animation" style (styles.js) are
 * the other way to get this look: they follow long descriptions better.
 * The model pages give few settings, so these tags, negatives and CFG are ones that tested well.
 * `drawsProfiles: false`: in 18 test images each, with six wordings, never a true side view.
 * `threeQuarterTags`: what it took to turn these models' characters halfway (camera-angle.js).
 */
const STIFF_THREE_QUARTER_TAGS = '(side view, from side, three-quarter view:1.3)';
const ANIMATION_NEGATIVE = 'worst quality, low quality, lowres, blurry, bad anatomy, bad hands, extra digits, deformed, signature, watermark, text';
const MODAL_ANIMATION_MODELS = [
  {
    id: 'dynavision-xl-v061',
    label: 'DynaVision XL: animated-film look',
    shortName: 'DynaVision XL',
    // https://civitai.com/models/122606 by socalguitarist. Made for simple prompts.
    qualityTags: '3d animated movie still, stylized 3d character render, highly detailed',
    negative: `${ANIMATION_NEGATIVE}, flat 2d drawing`,
    drawsProfiles: false,
    threeQuarterTags: STIFF_THREE_QUARTER_TAGS,
  },
  {
    id: 'samaritan-3d-cartoon-v4',
    label: 'Samaritan 3D Cartoon: exaggerated',
    shortName: 'Samaritan 3D Cartoon',
    // https://civitai.com/models/81270 by PromptSharingSamaritan
    qualityTags: '3d cartoon, 3d animated movie still, highly detailed',
    negative: `${ANIMATION_NEGATIVE}, flat 2d drawing`,
    guidance: 6,
    drawsProfiles: false,
    threeQuarterTags: STIFF_THREE_QUARTER_TAGS,
  },
  {
    id: 'tunix-3d-pony-v1',
    label: 'TUNIX 3D Pony: detailed, game-like',
    shortName: 'TUNIX 3D Pony',
    // https://civitai.com/models/558362 by ZyloO. The score tags are from the model page.
    qualityTags: 'score_9, score_8_up, score_7_up, 3d, blender \\(medium\\)',
    negative: `score_4, score_5, score_6, ${ANIMATION_NEGATIVE}`,
    guidance: 6,
    threeQuarterTags: '(three-quarter view, body turned to the side, looking to the side, looking away, both eyes visible:1.4)',
  },
].map(model => ({ ...CHECKPOINT_DEFAULTS, mode: 'normal', group: '3D animation models', sizes: DEFAULT_SIZES, ...model }));

/*
 * The general models again, in Furry mode: FURRY_LEAD_IN goes before the prompt, so they draw
 * an anthro character. Without it, a short furry prompt ("fox, male, explorer outfit") gave a
 * human man on Qwen-Image and an ordinary four-legged fox on ERNIE. Its wording was tested on
 * all of them: naming the upright, human-like body shape, snout and tail, and "fur, scales or
 * feathers" rather than only fur, gave anthro foxes, wolves and dragons most reliably.
 * The Style menu then picks the look. The service runs `serviceModel`; their images go in the
 * Furry History. Without the lead-in, the same models are in Normal mode.
 */
const FURRY_LOOK = "an animal head with a snout, the animal's fur, scales or feathers all over, and a tail";
const FURRY_LEAD_IN = 'furry art, anthro, a bipedal anthropomorphic animal character with a human-like body shape, '
  + FURRY_LOOK;
/** The same for a picture of two (two-characters.js). */
const FURRY_LEAD_IN_FOR_TWO = 'furry art, anthro, two characters together in one scene, each a bipedal anthropomorphic animal '
  + `with a human-like body shape, ${FURRY_LOOK}`;
/** Their order in the menu: most reliably anthro first. Z-Image Turbo is last: with a bare
 *  prompt ("wolf, female, red scarf") it drew a four-legged wolf; with clothes or a pose, fine. */
const GENERAL_FURRY_ORDER = ['qwen-image-2.1-turbo', 'qwen-image-2.1', 'ernie-image-turbo', 'flux2-klein-4b', 'z-image-turbo'];
const MODAL_GENERAL_FURRY_MODELS = GENERAL_FURRY_ORDER.map(id => MODAL_NORMAL_MODELS.find(m => m.id === id)).map(model => ({
  ...model,
  id: `furry-art:${model.id}`,
  serviceModel: model.id,
  label: `${model.shortName} (general model)`,
  mode: 'furry',
  group: 'General models, made furry',
  promptLeadIn: FURRY_LEAD_IN,
  promptLeadInForTwo: FURRY_LEAD_IN_FOR_TWO,
}));

/** Video models on Modal: 5-second clips with sound, at about 540p. */
const MODAL_VIDEO_MODELS = [
  { id: 'ltx-2.3-fast', label: 'LTX-2.3: fast, good sound', shortName: 'LTX-2.3', steps: 8, sizes: LTX_SIZES },
  { id: 'kandinsky-6-pro', label: 'Kandinsky 6 Pro: best quality, slower', shortName: 'Kandinsky 6 Pro', steps: 10, sizes: KANDINSKY_SIZES },
  { id: 'kandinsky-6-lite', label: 'Kandinsky 6 Lite: quick drafts', shortName: 'Kandinsky 6 Lite', steps: 10, sizes: KANDINSKY_SIZES },
].map(model => ({ mode: 'video', fixedSteps: true, ...model }));

/**
 * Every model the Modal service can run, in menu order: the furry checkpoints (with the same
 * defaults as on Civitai), the general models made furry, then the Normal models (general and
 * 3D animation) and the Video models.
 */
const MODAL_MODELS = [
  ...CIVITAI_MODELS.filter(m => m.air), ...MODAL_GENERAL_FURRY_MODELS,
  ...MODAL_NORMAL_MODELS, ...MODAL_ANIMATION_MODELS, ...MODAL_VIDEO_MODELS,
];

function modalModelFor(settings) {
  return MODAL_MODELS.find(m => m.id === settings.modalModel) ?? MODAL_MODELS[0];
}

/** The Modal models of one mode, in menu order. */
function modalModelsInMode(mode) {
  return MODAL_MODELS.filter(m => m.mode === mode);
}

/** True when Generate should make one image (or video) with each of several models ("Every model"). */
function isModalCompareAll(settings) {
  return settings.provider === 'modal' && settings.modalCompareAll === true;
}

/**
 * The models "Every model" runs: all of the chosen model's mode. In Furry mode, "Every furry
 * model" leaves out the general models and runs only the ones made for furry art.
 */
function modalCompareModels(settings) {
  const { mode } = modalModelFor(settings);
  const models = modalModelsInMode(mode);
  return mode === 'furry' && settings.modalCompareFurryOnly ? models.filter(m => m.isCheckpoint) : models;
}

/** How long the GPU of each kind of model usually takes to start, for the waiting message. */
const MODAL_START_TIMES = {
  checkpoint: { usual: 'usually 10–30 seconds', patienceMs: 60_000 },
  general: { usual: 'about 1 minute: the model is large', patienceMs: 3 * 60_000 },
  video: { usual: '1–3 minutes for a video, start-up included', patienceMs: 4 * 60_000 },
};

/** The MODAL_START_TIMES key for a model. */
function modalModelKind(model) {
  if (model.isCheckpoint) return 'checkpoint';
  return model.mode === 'video' ? 'video' : 'general';
}

const ModalProvider = {
  id: 'modal',
  label: 'Modal',
  modes: ['furry', 'normal', 'video'],

  describe(settings) {
    if (isModalCompareAll(settings)) {
      const models = modalCompareModels(settings);
      const { label, nouns } = MODES[models[0].mode];
      const which = models[0].mode === 'furry' && !settings.modalCompareFurryOnly
        ? 'every model in Furry mode' // the general ones too
        : `every ${label.toLowerCase()} model`;
      return `Modal · ${which} (${models.length} ${nouns})`;
    }
    const model = modalModelFor(settings);
    return `Modal · ${model.shortName ?? model.label}`;
  },

  defaultSteps(settings) {
    return modalModelFor(settings).steps;
  },

  modelOptions(settings) {
    const model = modalModelFor(settings);
    return {
      isCheckpoint: model.isCheckpoint === true, // has a negative prompt, CFG and quality tags
      guidance: model.guidance ?? null,
      negative: model.negative ?? '',
      qualityTags: model.qualityTags ?? '',
      mode: model.mode,
      sizes: model.sizes ?? DEFAULT_SIZES,
      fixedSteps: model.fixedSteps === true,
      loraFamily: model.loraFamily ?? null, // which LoRAs fit (see loras.js); null: none
      promptLeadIn: model.promptLeadIn ?? '', // general models in Furry mode: FURRY_LEAD_IN
      promptLeadInForTwo: model.promptLeadInForTwo ?? '',
      splitsPicture: model.isCheckpoint === true, // see modal_service/two_characters.py
      drawsProfiles: model.drawsProfiles !== false,
      threeQuarterTags: model.threeQuarterTags ?? '',
      name: model.shortName ?? model.label,
    };
  },

  /** The service address from Settings, checked and without a trailing slash. */
  baseUrl(settings) {
    const url = (settings.modalUrl ?? '').trim().replace(/\/+$/, '');
    if (!url) throw new ProviderError('Add your Modal service address in Settings first (it ends in .modal.run).');
    if (!/^https:\/\/[a-z0-9.-]+\.modal\.run$/i.test(url)) {
      throw new ProviderError('The Modal service address should look like https://yourname--gpu-image-api.us-east.modal.run');
    }
    return url;
  },

  headers(settings) {
    const key = (settings.modalKey ?? '').trim();
    if (!key) throw new ProviderError('Add your Modal app key in Settings first.');
    return { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  },

  async submit(job, settings, signal) {
    const base = this.baseUrl(settings);
    // A job can name its own model ("Every model" mode); otherwise the one chosen in Settings.
    const model = MODAL_MODELS.find(m => m.id === job.modelId) ?? modalModelFor(settings);
    const body = {
      prompt: job.prompt,
      model: model.serviceModel ?? model.id, // a general model made furry runs as itself
      width: job.width,
      height: job.height,
      steps: job.steps,
      seed: job.seed,
    };
    if (model.isCheckpoint) {
      // Same rule as Civitai: the safety filter steers away from mature results.
      body.negative_prompt = settings.safetyFilter === false
        ? (job.negativePrompt ?? '')
        : [job.negativePrompt, SAFE_NEGATIVE].filter(Boolean).join(', ');
      body.guidance = job.guidance ?? model.guidance;
      if (job.characters) {
        body.characters = job.characters; // [left, right] or [upper, lower] prompts (two-characters.js)
        body.stacked = job.stacked === true;
      }
    }
    if (job.loras?.length) {
      // The service downloads LoRAs from Civitai, which some authors don't allow.
      const civitaiOnly = job.loras.find(lora => !lora.downloadable);
      if (civitaiOnly) {
        throw new ProviderError(`The LoRA "${civitaiOnly.name}" can only be used on Civitai's own generator (its author `
          + "doesn't allow downloads). Turn it off, or use Civitai as the provider.");
      }
      body.loras = job.loras.map(lora => ({ version_id: lora.versionId, strength: lora.strength }));
    }
    const started = await requestJson(`${base}/generate`, {
      method: 'POST', headers: this.headers(settings), body: JSON.stringify(body), signal,
    }, 'Modal');
    if (!started?.call_id) throw new ProviderError('Modal accepted the request but sent back no job ID.');
    return { base, callId: started.call_id, modelName: model.shortName ?? model.label, kind: modalModelKind(model) };
  },

  async wait(ticket, settings, onStatus, signal) {
    const headers = this.headers(settings);
    const url = `${ticket.base}/result/${encodeURIComponent(ticket.callId)}`;
    // Jobs saved by earlier versions have the kinds "furry" (checkpoints) and "normal".
    const start = MODAL_START_TIMES[ticket.kind === 'normal' ? 'general' : ticket.kind] ?? MODAL_START_TIMES.checkpoint;
    const noun = ticket.kind === 'video' ? 'video' : 'image';

    // When every GPU type is busy, Modal queues the job until one frees up; after the usual
    // start-up time, say so rather than promising a quick start.
    const waitStartedAt = Date.now();
    const done = await pollUntil(async () => {
      const result = await requestJson(url, { headers, signal }, 'Modal');
      if (result?.status === 'done') return result;
      // The job itself failed on the GPU; retrying won't help.
      if (result?.status === 'failed') throw new ProviderError(`Modal couldn't make the ${noun}: ${result.error || 'unknown error'}`);
      if (result?.stage === 'running' && result.steps) {
        onStatus('running', `The GPU is generating your ${noun} (step ${result.step} of ${result.steps})…`);
      } else if (result?.stage === 'encoding') {
        onStatus('running', 'Putting the video and its sound together…');
      } else if (Date.now() - waitStartedAt < start.patienceMs) {
        onStatus('queue', `Starting a GPU on Modal (${start.usual})…`);
      } else {
        onStatus('queue', `Still waiting for Modal to free up a GPU. The first ${noun} after a deploy also takes a few minutes longer. You can close the app; it will be here when you come back.`);
      }
      return null;
    }, signal, troubleReporter(onStatus, 'running'));

    if (done.video) {
      return {
        videoBlob: base64ToBlob(done.video, 'video/mp4'),
        posterBlob: done.poster ? base64ToBlob(done.poster, 'image/jpeg') : null,
        seed: done.seed,
        model: ticket.modelName,
      };
    }
    if (!done.image) throw new ProviderError('Modal finished but returned no image.');
    return { imageUrl: `data:image/jpeg;base64,${done.image}`, seed: done.seed, model: ticket.modelName };
  },

  cancel(ticket, settings) {
    try {
      fetch(`${ticket.base}/cancel/${encodeURIComponent(ticket.callId)}`, {
        method: 'POST', headers: this.headers(settings),
      }).catch(() => {});
    } catch { /* no key: nothing to cancel with */ }
  },
};

/* ------------------------------------------------------------------ */
/* RunPod Serverless — your own (or a public) GPU endpoint.            */
/* Docs: https://docs.runpod.io/serverless/endpoints/operations        */
/* ------------------------------------------------------------------ */

/** Works with RunPod's public FLUX schnell endpoint. Edit in Settings for other workers. */
const RUNPOD_DEFAULT_ENDPOINT = 'black-forest-labs-flux-1-schnell';
const RUNPOD_DEFAULT_TEMPLATE = JSON.stringify({
  prompt: '{prompt}',
  width: '{width}',
  height: '{height}',
  num_inference_steps: '{steps}',
  seed: '{seed}',
  image_format: 'png',
}, null, 2);

const RunPodProvider = {
  id: 'runpod',
  label: 'RunPod Serverless',
  modes: ['normal'],

  describe(settings) {
    return `RunPod · ${settings.runpodEndpoint || 'no endpoint set'}`;
  },

  defaultSteps() {
    return 4;
  },

  headers(settings) {
    const key = settings.runpodKey.trim();
    if (!key) throw new ProviderError('Add your RunPod API key in Settings first.');
    return { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  },

  baseUrl(endpoint) {
    return `https://api.runpod.ai/v2/${encodeURIComponent(endpoint)}`;
  },

  /** Submits the job. If no worker is warm, RunPod boots a GPU for it (a "cold start"). */
  async submit(job, settings, signal) {
    const headers = this.headers(settings);
    const endpoint = settings.runpodEndpoint.trim();
    if (!endpoint) throw new ProviderError('Add a RunPod endpoint ID in Settings first.');
    const input = fillTemplate(settings.runpodTemplate, job);

    const submitted = await requestJson(`${this.baseUrl(endpoint)}/run`, {
      method: 'POST', headers, body: JSON.stringify({ input }), signal,
    }, 'RunPod');
    if (!submitted?.id) throw new ProviderError('RunPod accepted the request but sent back no job ID.');
    return { endpoint, jobId: submitted.id };
  },

  /**
   * Polls until the job finishes, then finds the image in its output.
   * Note: RunPod keeps results of finished jobs for about 30 minutes.
   */
  async wait(ticket, settings, onStatus, signal) {
    const headers = this.headers(settings);
    const statusUrl = `${this.baseUrl(ticket.endpoint)}/status/${encodeURIComponent(ticket.jobId)}`;

    const finished = await pollUntil(async () => {
      const status = await requestJson(statusUrl, { headers, signal }, 'RunPod');
      switch (status?.status) {
        case 'IN_QUEUE':
          onStatus('queue', 'Waiting for a GPU worker to boot (a cold start can take a minute or two)…');
          return null;
        case 'IN_PROGRESS':
          onStatus('running', 'The GPU is generating your image…');
          return null;
        case 'COMPLETED':
          return status;
        case 'FAILED':
        case 'CANCELLED':
        case 'TIMED_OUT': {
          const why = typeof status.error === 'string' ? status.error : JSON.stringify(status.error ?? '');
          throw new ProviderError(`RunPod job ${status.status.toLowerCase().replace('_', ' ')}${why ? `: ${why.slice(0, 300)}` : ''}`);
        }
        default:
          throw new ProviderError(`RunPod sent an unexpected status: ${status?.status}`);
      }
    }, signal, troubleReporter(onStatus, 'running'));

    const imageUrl = findImageInOutput(finished.output);
    if (!imageUrl) {
      const preview = JSON.stringify(finished.output ?? null).slice(0, 200);
      throw new ProviderError(`RunPod finished, but no image was found in the output: ${preview}`);
    }
    return { imageUrl, seed: finished.output?.seed, model: ticket.endpoint };
  },

  cancel(ticket, settings) {
    try {
      fetch(`${this.baseUrl(ticket.endpoint)}/cancel/${encodeURIComponent(ticket.jobId)}`, {
        method: 'POST', headers: this.headers(settings),
      }).catch(() => {});
    } catch { /* no key: nothing to cancel with */ }
  },
};

/* ------------------------------------------------------------------ */
/* Demo — no account, no GPU. Draws a picture locally to try the flow. */
/* ------------------------------------------------------------------ */

const DemoProvider = {
  id: 'demo',
  label: 'Demo (no GPU, no cost)',
  modes: ['furry', 'normal'],

  describe() {
    return 'Demo mode: no GPU is used';
  },

  defaultSteps() {
    return 4;
  },

  /** Nothing to send anywhere: the ticket is just the job, so a closed app redraws it on reopen. */
  async submit(job) {
    return { job };
  },

  cancel() {},

  async wait(ticket, settings, onStatus, signal) {
    const job = ticket.job;
    onStatus('queue', 'Pretending to start a GPU…');
    await sleep(1200, signal);
    onStatus('running', 'Pretending to generate…');
    await sleep(1500, signal);

    // Draw a gradient whose colours come from the prompt and seed, then the prompt text.
    const canvas = document.createElement('canvas');
    canvas.width = job.width;
    canvas.height = job.height;
    const ctx = canvas.getContext('2d');
    let hash = job.seed;
    for (const ch of job.prompt) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    const hueA = hash % 360;
    const hueB = (hueA + 60 + (hash % 120)) % 360;
    const gradient = ctx.createLinearGradient(0, 0, job.width, job.height);
    gradient.addColorStop(0, `hsl(${hueA} 80% 55%)`);
    gradient.addColorStop(1, `hsl(${hueB} 70% 25%)`);
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, job.width, job.height);

    ctx.fillStyle = 'rgba(255,255,255,0.92)';
    ctx.font = `600 ${Math.round(job.width / 18)}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    const words = job.prompt.split(/\s+/);
    const lines = [];
    let line = '';
    for (const word of words) {
      const test = line ? `${line} ${word}` : word;
      if (ctx.measureText(test).width > job.width * 0.8 && line) { lines.push(line); line = word; } else line = test;
    }
    if (line) lines.push(line);
    const lineHeight = job.width / 13;
    lines.slice(0, 8).forEach((text, i) => {
      ctx.fillText(text, job.width / 2, job.height / 2 + (i - (Math.min(lines.length, 8) - 1) / 2) * lineHeight);
    });

    const imageBlob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    return { imageBlob, seed: job.seed, model: 'demo' };
  },
};

/** All providers, keyed by id. app.js reads from here. */
const PROVIDERS = {
  civitai: CivitaiProvider,
  modal: ModalProvider,
  fal: FalProvider,
  runpod: RunPodProvider,
  demo: DemoProvider,
};
