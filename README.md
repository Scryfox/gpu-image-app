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
either: the app keeps retrying, and the image arrives when you're back. Civitai and fal.ai keep
results for a long time; Modal keeps them for about a day; RunPod keeps them for about 30 minutes after a job finishes, so
reopen within that window. Saved jobs older than a day are forgotten.

**Several images at once.** Pick **Images: 1–4** under Shape. Each image gets its own seed
(with a seed typed in under Advanced, the batch uses seed, seed+1, …, so it can be repeated)
and is billed separately. Images appear one at a time as they finish, and a batch survives
closing the app just like a single image. If one image fails, the others still arrive.

**Comparing models (Modal).** Choose **Every model** in the Model menu to make one image with
each Modal model from the same prompt and seed. Each model uses its own recommended tags,
negative prompt and CFG (anything typed under Advanced applies to all). Swipe through the
results to compare; each is labelled with its model.

**Swiping through images.** Images run oldest to newest, like a camera roll: swipe the big
image right for older images and left for newer ones, or tap the ‹ › arrows (arrow keys work
on a computer). The corner shows where you are, counted from the oldest, so the newest image
is e.g. "12 of 12". Deleting an image moves on to the next one. Each newly finished image is
shown as soon as it arrives.

**Saved prompts.** Tap **Save prompt** under the description to keep it, with its shape,
negative prompt, steps and CFG. Open **Saved prompts** and tap one to load it. Saving with
an existing name replaces that prompt. Saved prompts live in this browser only, so use
**Export backup** (share sheet → Save to Files) before clearing Safari's website data, and
**Import backup** to restore them, also on another device.

**Style.** The **Style** menu under the saved-prompt buttons adds a piece of text to the end of
your prompt, e.g. *Watercolor* adds "watercolor (medium), traditional media, soft colors, paper
texture". The text is shown under the menu. It works with every model and service, including
"Every model". Pick **＋ New style…** to make your own (a name and the text to add); select one
of yours to get a **Delete this style** button. The chosen style is remembered, saved with
saved prompts, shown under each image, and put back by **Reuse prompt**. Your own styles live in
this browser only.

No GPU is left running between images: you pay per image or per second of GPU time.

## Providers

| Provider | What you need | Cost (roughly) |
|---|---|---|
| **Civitai** (default, furry models) | Civitai API key + Buzz on your Civitai account | About 3 Buzz per image (1,000 Buzz = $1) |
| **Modal** (your own GPU service, same furry models) | A Modal account + a one-time deploy from GitHub: see [`modal_service/README.md`](modal_service/README.md) | About 1–2¢ per image |
| **fal.ai** (FLUX, general purpose) | API key from https://fal.ai/dashboard/keys | FLUX schnell is about $0.003 per megapixel |
| **RunPod Serverless** | API key + an endpoint ID (a public one, or one you deployed) | Per second of GPU time |
| **Demo** | Nothing | Free. Draws a placeholder locally, so you can try the app |

### Furry models (Civitai)

These run on Civitai's own GPUs, which already have the models loaded, so there's no
download wait. Images are paid with Buzz from your Civitai account. (They used to run on
fal.ai, but fal retired its endpoint for custom models in late 2026.)

| Model | Civitai page |
|---|---|
| **Lox's Furry Land V5** (default) | https://civitai.com/models/1977081, by DrLox |
| **Nova Furry XL v18** | https://civitai.com/models/503815, by Crody |
| **Indigo Furry Mix XL** | https://civitai.com/models/579632, by indigowing |
| **Nova Kemono XL v8** (2D, eastern look) | https://civitai.com/models/1641408, by Crody |
| **Nova Animal XL v12** (realistic fur, scales, feathers) | https://civitai.com/models/784543, by Crody |
| **FurryToonMix XL v3B** (western cartoon) | https://civitai.com/models/97479, by Epitaph |
| **Other Civitai model** | Paste any SDXL / Illustrious / Pony / NoobAI model link that includes `?modelVersionId=` |

- **Civitai key:** civitai.com → Account settings → API Keys.
- Each model comes with its author's recommended settings: Euler A sampler, 28 steps,
  CFG 5.5, quality tags added to the front of your prompt, and a default negative prompt.
  You can change all of these under **Advanced**.
- Prompts work best as e621-style tags: `wolf, anthro, male, red scarf, snowy forest, night`.
- **Safety filter** (Settings) is on by default and asks the provider to withhold explicit
  images. On Civitai, explicit images also need Buzz that permits mature content.
- Respect each model's licence: Lox's Furry Land asks for credit to its author, and limits
  commercial use.

### Your own GPU service (Modal)

`modal_service/` is a small server that runs the same Civitai checkpoints on a GPU you rent by
the second from Modal. It has no content filter of its own and needs no Buzz; the app's
**Safety filter** switch still adds safe-content words to the negative prompt when it's on.
The GPU starts when you tap Generate (about 10–30 seconds with the memory snapshot) and
shuts down 30 seconds after the image is done. You deploy it once from your phone with the
**Deploy GPU service to Modal** GitHub Action. Step-by-step instructions are in
[`modal_service/README.md`](modal_service/README.md).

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
| `providers.js` | All network code for Civitai, Modal, fal.ai, RunPod and Demo, behind one shared interface |
| `saved-prompts.js` | Saved prompts: storage, the list, and backup export/import |
| `styles.js` | The Style menu: built-in styles, your own styles, and the text they add |
| `swipe.js` | The sideways swipe gesture used to page through images |
| `sw.js` | Service worker: offline start and home-screen install (caches only the app's own files) |
| `manifest.webmanifest`, `icon*.png`, `icon.svg` | Home-screen name and icons |
| `modal_service/app.py` | The GPU server deployed to Modal: downloads checkpoints, generates images, small web API |
| `modal_service/README.md` | Setup steps for the Modal service |
| `.github/workflows/deploy-modal.yml` | GitHub Action that downloads the models and deploys the Modal service |

**Adding a provider:** add an object with `id`, `label`, `describe()`, `defaultSteps()`,
`submit()`, `wait()` and `cancel()` to `providers.js`, register it in `PROVIDERS`, and add an `<option>` plus its
settings fields (marked `data-provider="<id>"`) in `index.html`.

**After changing files:** bump `CACHE_NAME` in `sw.js` so installed copies pick up the change.
