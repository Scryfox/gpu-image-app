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
 *     wait(ticket, settings, onStatus, signal) -> Promise<{ imageUrl?, imageBlob?, seed?, model }>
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
    if (response.status === 401 || response.status === 403) {
      throw new ProviderError(`${label} rejected your API key (HTTP ${response.status}). Check it in Settings.`);
    }
    if (response.status === 402) {
      throw new ProviderError(`${label} says your account is out of credit (HTTP 402). Add funds on their website.`);
    }
    const detail = body?.detail ?? body?.error ?? body?.message ?? text.slice(0, 300);
    const detailText = typeof detail === 'string' ? detail : JSON.stringify(detail);
    // Rate limits and server errors are usually temporary.
    const retryable = response.status === 429 || response.status >= 500;
    throw new ProviderError(`${label} error (HTTP ${response.status}): ${detailText || 'no details given'}`, { retryable });
  }
  return body;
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

/* ------------------------------------------------------------------ */
/* fal.ai — serverless GPUs, pay per image. Docs: https://docs.fal.ai  */
/* ------------------------------------------------------------------ */

/*
 * Models offered for fal.ai. Two kinds:
 *
 *  - Hosted models (FLUX): fal runs them at their own endpoint.
 *  - Checkpoints: any Stable Diffusion XL file from Hugging Face or Civitai, run on fal's
 *    "fal-ai/lora" endpoint, which loads the file named in `checkpoint` onto the GPU.
 *    These take a negative prompt, a guidance (CFG) value, a sampler and quality tags.
 *
 * Defaults for each checkpoint follow its author's recommended settings.
 */
const CHECKPOINT_ENDPOINT = 'fal-ai/lora';

/** Shared defaults for Illustrious / NoobAI-based furry checkpoints. */
const ILLUSTRIOUS_DEFAULTS = {
  endpoint: CHECKPOINT_ENDPOINT,
  steps: 28,
  guidance: 5.5,
  scheduler: 'Euler A',
};

const FAL_MODELS = [
  {
    ...ILLUSTRIOUS_DEFAULTS,
    id: 'lox-furry-land-v5',
    label: "Lox's Furry Land V5 (needs Civitai key)",
    shortName: "Lox's Furry Land V5",
    // https://civitai.com/models/1977081 by DrLox; version 2820070 = V5.0
    checkpoint: 'https://civitai.com/api/download/models/2820070',
    qualityTags: 'masterpiece, best quality, amazing quality, very aesthetic, absurdres, furry, anthro',
    negative: 'worst_quality, bad_quality, poorly_detailed',
  },
  {
    ...ILLUSTRIOUS_DEFAULTS,
    id: 'nova-furry-xl-v12',
    label: 'Nova Furry XL v12',
    shortName: 'Nova Furry XL',
    // https://huggingface.co/John6666/nova-furry-xl-il-v120-sdxl (original by Crody on Civitai)
    checkpoint: 'John6666/nova-furry-xl-il-v120-sdxl',
    qualityTags: 'masterpiece, best quality, amazing quality, very aesthetic, absurdres, furry, anthro',
    negative: 'worst quality, bad quality, low quality, lowres, bad anatomy, signature, watermark',
  },
  {
    ...ILLUSTRIOUS_DEFAULTS,
    id: 'noobai-xl-1.1',
    label: 'NoobAI-XL 1.1 (anime + furry base)',
    shortName: 'NoobAI-XL 1.1',
    // https://huggingface.co/Laxhar/noobai-XL-1.1
    checkpoint: 'Laxhar/noobai-XL-1.1',
    qualityTags: 'masterpiece, best quality, newest, absurdres, highres, furry, anthro',
    negative: 'worst quality, old, early, low quality, lowres, signature, username, logo, bad hands, mutated hands',
  },
  {
    ...ILLUSTRIOUS_DEFAULTS,
    id: 'custom-checkpoint',
    label: 'Custom checkpoint (link set below)',
    shortName: 'Custom checkpoint',
    checkpoint: null, // taken from settings.falCustomModel
    qualityTags: '',
    negative: '',
  },
  { id: 'fal-ai/flux/schnell', endpoint: 'fal-ai/flux/schnell', label: 'FLUX.1 [schnell]: fast, general purpose', shortName: 'FLUX.1 schnell', steps: 4 },
  { id: 'fal-ai/flux/dev', endpoint: 'fal-ai/flux/dev', label: 'FLUX.1 [dev]: general purpose, higher quality', shortName: 'FLUX.1 dev', steps: 28 },
];

/** The chosen model's settings (falls back to the first model if the saved one was removed). */
function falModelFor(settings) {
  return FAL_MODELS.find(m => m.id === settings.falModel) ?? FAL_MODELS[0];
}

/**
 * Where fal should download a checkpoint from. Civitai only allows downloads with an API key,
 * which is added to the link as ?token=. Hugging Face IDs and other links are used as they are.
 */
function checkpointSource(model, settings) {
  const source = (model.checkpoint ?? settings.falCustomModel ?? '').trim();
  if (!source) throw new ProviderError('Paste a Hugging Face model ID or a download link for the custom checkpoint in Settings.');
  if (!/^https:\/\/civitai\.com\//i.test(source)) return source;

  const civitaiKey = settings.civitaiKey.trim();
  if (!civitaiKey) {
    throw new ProviderError('This model is downloaded from Civitai, which needs your Civitai API key. Add it in Settings.');
  }
  const url = new URL(source);
  url.searchParams.set('token', civitaiKey);
  return url.toString();
}

const FalProvider = {
  id: 'fal',
  label: 'fal.ai',

  describe(settings) {
    return `fal.ai · ${falModelFor(settings).shortName}`;
  },

  defaultSteps(settings) {
    return falModelFor(settings).steps;
  },

  /** What the Advanced section offers for the chosen model (see app.js). */
  modelOptions(settings) {
    const model = falModelFor(settings);
    const isCheckpoint = model.endpoint === CHECKPOINT_ENDPOINT;
    return {
      isCheckpoint,
      guidance: model.guidance ?? null,
      negative: model.negative ?? '',
      qualityTags: model.qualityTags ?? '',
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
    const isCheckpoint = model.endpoint === CHECKPOINT_ENDPOINT;

    // Inputs every fal image model understands.
    const input = {
      prompt: job.prompt,
      image_size: { width: job.width, height: job.height },
      num_inference_steps: job.steps,
      seed: job.seed,
      num_images: 1,
      enable_safety_checker: settings.safetyFilter !== false,
    };
    // Extra inputs for Stable Diffusion XL checkpoints.
    if (isCheckpoint) {
      Object.assign(input, {
        model_name: checkpointSource(model, settings),
        negative_prompt: job.negativePrompt ?? '',
        guidance_scale: job.guidance ?? model.guidance,
        scheduler: model.scheduler,
        prompt_weighting: true, // allows (word:1.2) emphasis and prompts longer than 77 tokens
        image_format: 'png',
      });
    }

    const submitted = await requestJson(`https://queue.fal.run/${model.endpoint}`, {
      method: 'POST', headers, body: JSON.stringify(input), signal,
    }, 'fal.ai');
    const { status_url: statusUrl, response_url: responseUrl, cancel_url: cancelUrl } = submitted ?? {};
    if (!statusUrl || !responseUrl) throw new ProviderError('fal.ai accepted the job but sent back no status link.');
    return { statusUrl, responseUrl, cancelUrl: cancelUrl ?? null, isCheckpoint, modelName: model.shortName };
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
          onStatus('running', ticket.isCheckpoint
            ? 'The GPU is loading the model and generating (a model\'s first run can take a few minutes)…'
            : 'The GPU is generating your image…');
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
    return { imageUrl: image.url, seed: result.seed, model: ticket.modelName };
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
  fal: FalProvider,
  runpod: RunPodProvider,
  demo: DemoProvider,
};
