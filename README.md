# GPU Image

A phone-friendly web app that rents a cloud GPU, generates an image from your prompt,
downloads it to your phone and shows it. It can be installed to your home screen like an app.

## How it works

1. **Starting a GPU.** The app sends your prompt to a serverless GPU provider. The provider
   assigns a GPU, or boots one if none is warm.
2. **Generating.** The app checks the job's status every 1–3 seconds and shows progress.
   Cancel stops the job at the provider.
3. **Downloading.** The finished image is downloaded and stored on the phone (IndexedDB), so
   it stays in History even after the provider's link expires.
4. **Displaying.** The image is shown full width. **Save to phone** opens the share sheet
   ("Save Image" on iPhone, save to Photos/Files on Android).

**You can close the app mid-generation.** The image is made on the provider's servers, so
it keeps going without you. As soon as the provider accepts a job, the app saves its
tracking details on your phone. When you reopen the app, it checks on the job and then
downloads and shows the image. Switching apps or losing signal briefly doesn't fail a job
either: the app keeps retrying, and the image arrives when you're back. fal.ai keeps
results for a long time; RunPod keeps them for about 30 minutes after a job finishes, so
reopen within that window. Saved jobs older than a day are forgotten.

No GPU is left running between images: you pay per image or per second of GPU time.

## Providers

| Provider | What you need | Cost (roughly) |
|---|---|---|
| **fal.ai** (default) | API key from https://fal.ai/dashboard/keys | FLUX schnell is about $0.003 per megapixel |
| **RunPod Serverless** | API key + an endpoint ID (a public one, or one you deployed) | Per second of GPU time |
| **Demo** | Nothing | Free. Draws a placeholder locally, so you can try the app |

### Furry models (fal.ai)

These run as Stable Diffusion XL checkpoints on fal.ai, which downloads the model onto its GPU.
The first image from a model can take a few minutes while it downloads (about 7 GB); after
that it's much faster.

| Model | Where it comes from | Needs |
|---|---|---|
| **Lox's Furry Land V5** (default) | [Civitai, by DrLox](https://civitai.com/models/1977081) | fal.ai key + Civitai API key |
| **Nova Furry XL v12** | [Hugging Face copy](https://huggingface.co/John6666/nova-furry-xl-il-v120-sdxl) of Crody's model | fal.ai key |
| **NoobAI-XL 1.1** | [Hugging Face](https://huggingface.co/Laxhar/noobai-XL-1.1) | fal.ai key |
| **Custom checkpoint** | Any SDXL Hugging Face ID or Civitai download link | fal.ai key (+ Civitai key for Civitai links) |

- Each model comes with its author's recommended settings: Euler A sampler, 28 steps,
  CFG 5.5, quality tags added to the front of your prompt, and a default negative prompt.
  You can change all of these under **Advanced**.
- Prompts work best as e621-style tags: `wolf, anthro, male, red scarf, snowy forest, night`.
- **Civitai key:** create one at civitai.com → Account settings → API Keys. It is sent to
  fal.ai inside the download link so their GPU can fetch the model.
- **Safety filter** (Settings) is on by default and blocks explicit images. Turn it off to
  allow them.
- Respect each model's licence: Lox's Furry Land asks for credit to its author, and limits
  commercial use.

For RunPod, the JSON sent to the worker is editable in Settings, because each worker expects
different input. The app finds the image in the worker's output whether it's a URL or base64.

## Put it on your phone

The app is plain static files, so any static host works. The easiest free option is GitHub Pages:

1. Create a GitHub repository and upload every file in this folder.
2. In the repository, open **Settings → Pages**, set **Source** to "Deploy from a branch",
   choose `main` and `/ (root)`, then save.
3. After a minute, open `https://<your-username>.github.io/<repo-name>/` on your phone.
4. Add it to your home screen: **iPhone** Safari → Share → *Add to Home Screen*.
   **Android** Chrome → ⋮ menu → *Install app*.
5. Open Settings (gear icon), paste your API key, save, and generate.

It must be served over **https** for installing and offline start to work. To try it on a
computer first, run `python3 -m http.server 8000` in this folder and open http://localhost:8000.

## Security note

Your API key is stored only in the browser on your phone (localStorage) and is sent only to
the provider you chose. It is never written into the app's files, so the hosted site is safe
to share: each person who opens it enters their own key. Anyone who can unlock your phone
could read the key from Settings. If a key leaks, revoke it in the provider's dashboard,
and set a spending limit at the provider to be safe.

## Files

| File | Purpose |
|---|---|
| `index.html` | Page layout and styles |
| `app.js` | Screen logic: settings, the generate flow, progress, saving, history |
| `providers.js` | All network code for fal.ai, RunPod and Demo, behind one shared interface |
| `sw.js` | Service worker: offline start and home-screen install (caches only the app's own files) |
| `manifest.webmanifest`, `icon*.png`, `icon.svg` | Home-screen name and icons |

**Adding a provider:** add an object with `id`, `label`, `describe()`, `defaultSteps()` and
`generate()` to `providers.js`, register it in `PROVIDERS`, and add an `<option>` plus its
settings fields (marked `data-provider="<id>"`) in `index.html`.

**After changing files:** bump `CACHE_NAME` in `sw.js` so installed copies pick up the change.
