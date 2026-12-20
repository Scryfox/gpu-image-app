/*
 * providers.js — talks to the GPU cloud providers.
 *
 * Every provider exposes the same shape so app.js doesn't care which one is in use:
 *
 *   {
 *     id, label,
 *     describe(settings) -> short text shown under the Generate button
 *     generate(job, settings, onStatus, signal) -> Promise<{ imageUrl?, imageBlob?, seed?, model }>
 *   }
 *
 *   job      = { prompt, width, height, steps, seed }
 *   onStatus = (stage, message) => void, where stage is "queue" (waiting for / booting a GPU)
 *              or "running" (the GPU is generating)
 *   signal   = AbortSignal; aborting cancels polling and asks the provider to cancel the job
 */
'use strict';

/* ------------------------------------------------------------------ */
/* Shared helpers                                                      */
/* ------------------------------------------------------------------ */

/** An error whose message is safe and helpful to show to the user as-is. */
class ProviderError extends Error {}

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
    // A TypeError here means the request never got an answer: offline, DNS, or blocked by the browser.
    throw new ProviderError(`Couldn't reach ${label}. Check your internet connection and try again.`);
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
    throw new ProviderError(`${label} error (HTTP ${response.status}): ${detailText || 'no details given'}`);
  }
  return body;
}

/**
 * Calls `check()` repeatedly until it returns a truthy value, which is returned.
 * Waits a little longer between each attempt, up to POLL_MAX_MS.
 */
async function pollUntil(check, signal) {
  const startedAt = Date.now();
  let delay = POLL_START_MS;
  while (Date.now() - startedAt < POLL_TIMEOUT_MS) {
    const result = await check();
    if (result) return result;
    await sleep(delay, signal);
    delay = Math.min(delay * 1.3, POLL_MAX_MS);
  }
  throw new ProviderError('Gave up after 20 minutes without a result. The provider may be overloaded; try again.');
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

  async generate(job, settings, onStatus, signal) {
    const key = settings.falKey.trim();
    if (!key) throw new ProviderError('Add your fal.ai API key in Settings first.');

    const headers = { Authorization: `Key ${key}`, 'Content-Type': 'application/json' };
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

    // 1. Put the job in fal's queue. fal assigns (and if needed boots) a GPU for it.
    onStatus('queue', 'Requesting a GPU from fal.ai…');
    const submitted = await requestJson(`https://queue.fal.run/${model.endpoint}`, {
      method: 'POST', headers, body: JSON.stringify(input), signal,
    }, 'fal.ai');
    const { status_url: statusUrl, response_url: responseUrl, cancel_url: cancelUrl } = submitted ?? {};
    if (!statusUrl || !responseUrl) throw new ProviderError('fal.ai accepted the job but sent back no status link.');

    // 2. Poll until the GPU has finished.
    try {
      await pollUntil(async () => {
        const status = await requestJson(statusUrl, { headers, signal }, 'fal.ai');
        switch (status?.status) {
          case 'IN_QUEUE':
            onStatus('queue', status.queue_position > 0
              ? `Waiting for a GPU: ${status.queue_position} ahead of you`
              : 'A GPU is being assigned…');
            return false;
          case 'IN_PROGRESS':
            onStatus('running', isCheckpoint
              ? 'The GPU is loading the model and generating (a model\'s first run can take a few minutes)…'
              : 'The GPU is generating your image…');
            return false;
          case 'COMPLETED':
            return true;
          default:
            throw new ProviderError(`fal.ai sent an unexpected status: ${status?.status}`);
        }
      }, signal);
    } catch (err) {
      // Don't pay for a job nobody is waiting for.
      if (err.name === 'AbortError' && cancelUrl) fetch(cancelUrl, { method: 'PUT', headers }).catch(() => {});
      throw err;
    }

    // 3. Fetch the result, which holds a link to the image file.
    const result = await requestJson(responseUrl, { headers, signal }, 'fal.ai');
    const image = result?.images?.[0];
    if (!image?.url) throw new ProviderError('fal.ai finished but returned no image.');
    if (result.has_nsfw_concepts?.[0]) {
      throw new ProviderError('fal.ai\'s safety filter blocked this image. Reword the prompt, or turn the filter off in Settings.');
    }
    return { imageUrl: image.url, seed: result.seed ?? job.seed, model: model.shortName };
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

  async generate(job, settings, onStatus, signal) {
    const key = settings.runpodKey.trim();
    const endpoint = settings.runpodEndpoint.trim();
    if (!key) throw new ProviderError('Add your RunPod API key in Settings first.');
    if (!endpoint) throw new ProviderError('Add a RunPod endpoint ID in Settings first.');

    const headers = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
    const base = `https://api.runpod.ai/v2/${encodeURIComponent(endpoint)}`;
    const input = fillTemplate(settings.runpodTemplate, job);

    // 1. Submit the job. If no worker is warm, RunPod boots a GPU for it (a "cold start").
    onStatus('queue', 'Asking RunPod to start a GPU worker…');
    let job_ = await requestJson(`${base}/run`, {
      method: 'POST', headers, body: JSON.stringify({ input }), signal,
    }, 'RunPod');
    if (!job_?.id) throw new ProviderError('RunPod accepted the request but sent back no job ID.');
    const jobId = job_.id;

    // 2. Poll until it finishes.
    try {
      job_ = await pollUntil(async () => {
        const status = await requestJson(`${base}/status/${encodeURIComponent(jobId)}`, { headers, signal }, 'RunPod');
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
      }, signal);
    } catch (err) {
      if (err.name === 'AbortError') fetch(`${base}/cancel/${encodeURIComponent(jobId)}`, { method: 'POST', headers }).catch(() => {});
      throw err;
    }

    // 3. Find the image wherever this worker put it in its output.
    const imageUrl = findImageInOutput(job_.output);
    if (!imageUrl) {
      const preview = JSON.stringify(job_.output ?? null).slice(0, 200);
      throw new ProviderError(`RunPod finished, but no image was found in the output: ${preview}`);
    }
    return { imageUrl, seed: job_.output?.seed ?? job.seed, model: endpoint };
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

  async generate(job, settings, onStatus, signal) {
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
