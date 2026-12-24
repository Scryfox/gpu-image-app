# GPU Image

A phone-friendly web app that rents a cloud GPU, generates an image (or a short video) from
your prompt, downloads it to your phone and shows it. It can be installed to your home screen
like an app.

**Furry, Normal or Video.** The switch at the top of the form picks what to make:

- **Furry**: furry-art models (Stable Diffusion XL checkpoints such as Lox's Furry Land), on
  Civitai or your own Modal service.
- **Normal**: general-purpose image models (Qwen-Image 2.1, Z-Image, ERNIE-Image, FLUX.2) and
  3D-animation models on your Modal service, and ChatGPT's own image models (GPT Image 2.5 and
  2.6), Nano Banana 3, Seedream 5.5 and FLUX.1 on fal.ai.
- **Video**: 5-second clips with sound (LTX-2.3, Kandinsky 6), on your Modal service.

Each mode has its own model menu and its own History, and the app remembers your provider and
model for each: tap Furry and you're back on the furry model you used last, with your furry
images. Swiping, the "3 of 12" counter and **Delete all** only cover the open mode. If something
finishes while another mode is open, it goes to its own mode's History and a note says where.
(Images from before modes existed are sorted for you: FLUX images from fal.ai or RunPod go to
Normal, the rest to Furry.) If a mode needs a provider you haven't
set up yet (Video needs Modal), a note under the switch says so. In Normal mode the Model menu
lists the models of both Modal and fal.ai: picking one switches to its provider.

## How it works

1. **Starting a GPU.** The app sends your prompt to a serverless GPU provider. The provider
   assigns a GPU, or boots one if none is warm.
2. **Generating.** The app checks the job's status every 1–3 seconds and shows progress.
   Cancel stops the job at the provider.
3. **Downloading.** The finished image is downloaded and stored on the phone (IndexedDB), so
   it stays in History even after the provider's link expires.
4. **Displaying.** The image is shown full width. **Save** opens the share sheet
   ("Save Image" on iPhone, save to Photos/Files on Android).

**You can close the app mid-generation.** The image is made on the provider's servers, so
it keeps going without you. As soon as the provider accepts a job, the app saves its
tracking details on your phone. When you reopen the app, it checks on the job and then
downloads and shows the image. Switching apps or losing signal briefly doesn't fail a job
either: the app keeps retrying, and the image arrives when you're back. Civitai and fal.ai keep
results for a long time; Modal keeps them for about a day; RunPod keeps them for about 30 minutes after a job finishes, so
reopen within that window. Saved jobs older than a day are forgotten.

**Several images at once.** Pick **Images: 1–4** under Shape (**Videos: 1–4** in Video mode). Each image gets its own seed
(with a seed typed in under Advanced, the batch uses seed, seed+1, …, so it can be repeated)
and is billed separately. Images appear one at a time as they finish, and a batch survives
closing the app just like a single image. If one image fails, the others still arrive.

**Comparing models (Modal).** Choose **Every model** in the Model menu to make one image (or
video) with each Modal model of the current mode, from the same prompt and seed. Each model
uses its own size for the chosen shape, and its own recommended tags, negative prompt and CFG
(anything typed under Advanced applies to all). Swipe through the results to compare; each is
labelled with its model. In Normal mode that's 8 images: the 5 general models and the 3 for 3D
animation. The fal.ai models aren't part of it. Furry mode has two choices:

- **Every furry model:** 6 images, one with each model made for furry art.
- **Every model, general ones too:** 11 images, adding the 5 general models made furry (below).

**Furry art from the general models (Modal).** In Furry mode, the Model menu on Modal has two
groups: **Furry models** (made for furry art) and **General models, made furry**: Qwen-Image
2.1 Turbo, Qwen-Image 2.1, ERNIE-Image Turbo, FLUX.2 klein 4B and Z-Image Turbo. These are
the Normal models, which follow long, plain-English descriptions closely, but weren't made for
furry art: with a short prompt like "fox, male, explorer outfit", Qwen-Image drew a human man
and ERNIE an ordinary four-legged fox. So in Furry mode the app puts this lead-in before your
prompt (its start is shown under the Model menu):

> furry art, anthro, a bipedal anthropomorphic animal character with a human-like body shape,
> an animal head with a snout, the animal's fur, scales or feathers all over, and a tail

Then pick a look from **Furry art styles** in the Style menu. Their images go in Furry
History, and the same models without the lead-in are still in Normal mode. From testing:

- Say what the character wears or does ("explorer outfit, leather satchel, standing in a
  forest"). With only a species and a colour, the general models sometimes draw an ordinary
  animal. Z-Image Turbo does this most, so it's last in the menu.
- For scales or feathers, name them ("dragon, green scales, horns, wings"): Qwen-Image tends
  to give a dragon fur.
- They know far fewer furry tags, species and art styles than the furry models, but they
  follow long descriptions more closely, and Qwen-Image can draw lettering.
- Z-Image Turbo and FLUX.2 klein take LoRAs here too, e.g. a furry-style LoRA made for
  Z-Image Turbo from Civitai.
- They cost like Normal images (a few cents each) and start like them (about a minute).

**3D animation characters.** Two ways to get the look of a 3D-animated film:

- **The "3D animation" style** in the Style menu, with any model. In plain sentences, on the
  general models (Qwen-Image, Z-Image and FLUX.2 did it best in testing; ERNIE leans realistic)
  or ChatGPT's image models, it follows detailed descriptions most closely. For 3D furry
  characters, use it in Furry mode with a general model made furry (Z-Image, FLUX.2 or Qwen): the
  furry models themselves only move partway, to smoother shading.
- **The 3D animation models** in Normal mode on Modal: DynaVision XL (the classic animated-film
  look), Samaritan 3D Cartoon (rounder and more exaggerated) and TUNIX 3D Pony (detailed, like a
  game character). They always draw 3D, cost as little as the furry models, and take SDXL LoRAs
  and a negative prompt, but they miss details in long descriptions more often.

**ChatGPT's image models (fal.ai).** GPT Image 2.5 is OpenAI's ChatGPT Images 2.5
for use in other apps. It can't be downloaded to run on Modal, so the app uses it through fal.ai,
paid per image. *Flare* is
the quicker version, *Sunburst* takes longer and draws finer detail, and 2.6 is a newer version of
both. They follow long descriptions closely and spell signs and labels correctly. Choose their
**quality** in Settings → fal.ai: Low already looks good and costs a tenth of High. They have no
seed, steps or negative prompt, so Advanced hides, and OpenAI's own content filter always
applies. The nearest model you can run on Modal is Qwen-Image 2.1.

**Shape and size.** Square, Portrait and Landscape give each model the size it was made for:
1024×1024 (and 768×1344) for most image models, 2048×2048 (and 1536×2752) for Qwen-Image,
1024×1024 (and 1024×1536) for GPT Image, about 540p for video. The size is shown under the Shape chips.

**Videos.** A finished video plays on a loop, silently at first (phones only autoplay silent
video): tap **Sound off** to hear it, **Pause** to stop it. Swipe between videos and images as
usual; videos have a ▶ badge in History. **Save** shares the MP4 ("Save Video" on
iPhone).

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
"Every model". The **Furry art styles** (Cel-shaded, Soft painted, Toony, Realistic fur, Kemono,
Painted comic) are written in plain words, so the general models follow them as well as the
furry models do; each was tried on the general models before going in. Pick **＋ New style…** to make your own (a name and the text to add); select one
of yours to get a **Delete this style** button. The chosen style is remembered, saved with
saved prompts, shown under each image, and put back by **Reuse**. Your own styles live in
this browser only.

**Camera angles.** Models tend to turn characters towards the viewer, at eye level, so a plain
"in profile" often gives a three-quarter view, and the general models mostly ignore "bird's-eye
view". When your prompt asks for one of the angles below and the model needs help with it, the app
adds stronger wording in front and says so under the description: weighted tags for the furry
and 3D animation models, a sentence for the general ones. Video prompts are sent as typed.

- *Profile:* write "in profile", "side view", "from side", "seen from the side"… In testing this
  gave side views on all the furry models, TUNIX 3D Pony, Qwen-Image, Z-Image and FLUX.2 klein,
  and more often than before on ERNIE-Image, which rewrites prompts itself. DynaVision XL and
  Samaritan 3D Cartoon don't draw profiles whatever the wording; the app says so and names
  models that do.
- *Three-quarter view:* write "three-quarter view", "three-quarters view", "3/4 view", "3/4
  angle"… This works on all the image models. "Three-quarter shot" and "three-quarter length"
  are left alone, as they usually mean the framing, and so is a three-quarter view from behind.
- *From below:* write "from below", "low angle", "worm's-eye view"… The furry and 3D animation
  models follow these as typed, very steeply; the general models get the extra wording. On the
  furry models prefer "from below, low angle": "worm's-eye view" sometimes adds an actual worm.
- *From above:* write "from above", "high angle", "bird's-eye view", "overhead shot"… The furry
  and general models get extra wording.
- *Tilted:* write "dutch angle". The furry models follow it as typed. The general models get the
  extra wording; they tilt landscapes strongly, but pictures of characters only a little.
- *Fisheye:* write "fisheye lens". The furry and general models follow it as typed.
- *Combining:* one of each kind works together, e.g. "low angle, dutch angle, in profile". On the
  furry models, a profile or three-quarter view makes the low angle less steep.
- *Direction:* the general models turn characters to the left of the picture unless you write
  "facing right"; the furry and 3D animation models choose for themselves.

**Two characters.** From one prompt that describes two characters, the furry models mix them up:
in tests the fox wore the wolf's scarf and jacket in nearly every image. In Furry mode, tick
**Two characters** under the prompt to give each one a box of their own:

- the main box is the scene they share and what they do *together* ("dancing together, ballroom");
- **Placement** is "Side by side", or "One above the other" for poses such as riding piggyback,
  sitting on shoulders or pinning someone down;
- **Left character** and **Right character** (or **Upper** and **Lower**) hold each one's looks
  *and what that one does* ("male wolf, red scarf, kneeling, holding out a flower"; "female fox,
  blue dress, standing, hands on cheeks").

**Who does what.** Give each one a pose and an action in their own box: that is the surest way. You
can also write it in the main box as a simple sentence that names them by species, name, or "he"
and "she" ("the wolf stands next to the kneeling fox", "the fox gives the wolf flowers"). On Modal's
furry models the app then gives each part of the sentence only to the character it's about, and
shows under the boxes how it was read. What follows a comma without a name belongs to the one just
named ("the wolf is kneeling, holding a flower, the fox is standing, arms crossed"), up to the
place or the next name. If it was read wrong, write it in the boxes instead. When
the main box says something only one of them can be doing, such as "kneeling", without saying who,
the app asks. The code for this is in `who-does-what.js`.

On Modal, the furry models then draw each part of the picture from its own description, and the
border between the two follows their bodies. Very different poses work well (kneeling and standing, playing guitar and dancing, lying down and
bending over), also from below, from above or tilted: put the camera angle in the main box. Things
to know:

- Keep looks and clothes out of the main box: both characters read it.
- Choose "One above the other" when one is on top; the app suggests it for such poses. Side by
  side, each one's half then covers both bodies, and they swap clothes, fur or faces. Portrait
  suits it best.
- Where two bodies touch, a sleeve, trouser leg or arm can still get the other one's color. Make a
  few images, or swap left and right.
- A LoRA works on the whole picture, so one for a particular character changes both.
- When one is kneeling, sitting, crouching or lying down and the other isn't, or one pats the
  other's head, the app frames the
  picture wide so that both heads are in it, and says so under the description. Otherwise the
  models often cut off the standing one's head, and the low one then gets the expression meant
  for the other. Write "close-up", "upper body" or "wide shot" to choose the framing yourself.
- Side by side, Square and Landscape give the two the most room.
- "Talking to each other" tends to add speech bubbles; "looking at each other" doesn't.
- The general models made furry get the same descriptions as sentences ("The character on the
  left: …"), so both **Every model** choices work. Civitai can't draw the sides separately, so there the two can
  still share clothes or colors.
- The characters are saved with saved prompts and put back by **Reuse**.

**LoRAs.** A LoRA is a small add-on file that teaches a model a style, a look or a concept.
When the chosen model can use them, a **LoRAs** box appears under the Style menu:

1. Find a LoRA on [Civitai](https://civitai.com/models?types=LORA) that's made for the model
   you use (its page says "Base Model"), and copy the page's link.
2. Open **LoRAs**, paste the link and tap **Add**. The app looks it up on Civitai and adds it,
   turned on.
3. Turn each LoRA on or off with its tick box and set its **strength** (1 is normal, lower is
   subtler, below 0 works against it). If it lists **trigger words**, tap one to add it to
   your prompt: most LoRAs only work when their word is in the prompt.

Which models take which LoRAs:

| Models | LoRAs made for (Civitai "Base Model") | Runs on |
|---|---|---|
| The furry models (not the general ones made furry) | SDXL 1.0, Pony, Illustrious or NoobAI | Civitai or Modal |
| Normal: the 3D animation models | SDXL 1.0, Pony, Illustrious or NoobAI | Modal |
| Normal: Z-Image Turbo | ZImageTurbo | Modal |
| Normal: FLUX.2 klein 4B | Flux.2 Klein 4B (not other FLUX.2 models) | Modal |

The other Normal models and the Video models don't take LoRAs, so the box hides for them. Up to
5 LoRAs can be on at once per model. LoRAs that are on are sent with every image, shown under
it, saved with saved prompts and put back by **Reuse**. The list lives in this browser only.

On **Modal**, the service downloads each LoRA from Civitai the first time it's used (the first
image with a new LoRA takes a few seconds longer) and keeps it for later. Some authors only allow
their LoRA on Civitai's own generator: those work with the Civitai provider but not on Modal,
and the app says so. A LoRA that needs you to accept its terms on Civitai first only downloads
after you've done that with the account whose key is in the Modal service.

No GPU is left running between images: you pay per image or per second of GPU time.

## Providers

| Provider | What you need | Cost (roughly) |
|---|---|---|
| **Civitai** (default, furry models) | Civitai API key + Buzz on your Civitai account | About 3 Buzz per image (1,000 Buzz = $1) |
| **Modal** (your own GPU service: furry, normal and video models) | A Modal account + a one-time deploy from GitHub: see [`modal_service/README.md`](modal_service/README.md) | Furry about 1–2¢ per image, Normal a few cents, Video roughly 10–40¢ per clip |
| **fal.ai** (ChatGPT's image models, Nano Banana 3, Seedream 5.5, FLUX.1: normal images) | API key from https://fal.ai/dashboard/keys, and credit on your fal account | See [the table below](#top-hosted-models-falai) |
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

`modal_service/` is a small server that runs all three modes on GPUs you rent by the second
from Modal: the same furry checkpoints as Civitai, plus the Normal and Video models below. It
needs no Buzz. A GPU starts when you tap Generate and shuts down 30 seconds after the last
result. You deploy it once from your phone with the **Deploy GPU service to Modal** GitHub
Action. Step-by-step instructions are in [`modal_service/README.md`](modal_service/README.md).

**Normal models** (general-purpose images; run on an L40S GPU, or an 80 GB A100 or H100 for Qwen-Image):

| Model | Good at | Hugging Face page | Licence |
|---|---|---|---|
| **Qwen-Image 2.1 Turbo** (default) | Best all-rounder: follows long prompts, draws text, 2048-pixel images in 8 steps | [Qwen/Qwen-Image-2.1-Turbo](https://huggingface.co/Qwen/Qwen-Image-2.1-Turbo) | Qwen research licence (personal, non-commercial use) |
| **Qwen-Image 2.1** | Highest quality, 40 steps (Steps can be changed), slower | [Qwen/Qwen-Image-2.1](https://huggingface.co/Qwen/Qwen-Image-2.1) | Qwen research licence |
| **Z-Image Turbo** | Photo-realistic people and places, 9 steps | [Tongyi-MAI/Z-Image-Turbo](https://huggingface.co/Tongyi-MAI/Z-Image-Turbo) | Apache 2.0 |
| **ERNIE-Image Turbo** | Busy scenes; expands short prompts for you | [baidu/ERNIE-Image-Turbo](https://huggingface.co/baidu/ERNIE-Image-Turbo) | Apache 2.0 |
| **FLUX.2 [klein] 4B** | Quickest (4 steps), good for drafts | [black-forest-labs/FLUX.2-klein-4B](https://huggingface.co/black-forest-labs/FLUX.2-klein-4B) | Apache 2.0 |

**3D animation models** (Normal mode; Stable Diffusion XL checkpoints, on the same GPUs and at the
same cost as the furry models):

| Model | Look | Civitai page |
|---|---|---|
| **DynaVision XL** v0.6.1 | Animated-film characters, warm and detailed | https://civitai.com/models/122606, by socalguitarist |
| **Samaritan 3D Cartoon** v4 | Rounder, exaggerated cartoon faces | https://civitai.com/models/81270, by PromptSharingSamaritan |
| **TUNIX 3D Pony** v1 | Detailed, like a game character | https://civitai.com/models/558362, by ZyloO |

**Video models** (5 seconds at 24 fps with sound, about 540p; run on an H200 or B200 GPU):

| Model | Good at | Hugging Face page | Licence |
|---|---|---|---|
| **LTX-2.3** (default) | Fastest, with matching sound and speech | [diffusers/LTX-2.3-Distilled-Diffusers](https://huggingface.co/diffusers/LTX-2.3-Distilled-Diffusers) | LTX-2 open licence (free for personal use) |
| **Kandinsky 6 Pro** | Best motion and detail, slower | [kandinskylab/Kandinsky-6.0-Pro-distill-5s-Diffusers](https://huggingface.co/kandinskylab/Kandinsky-6.0-Pro-distill-5s-Diffusers) | MIT |
| **Kandinsky 6 Lite** | Quick drafts | [kandinskylab/Kandinsky-6.0-Lite-distill-5s-Diffusers](https://huggingface.co/kandinskylab/Kandinsky-6.0-Lite-distill-5s-Diffusers) | MIT |

The general and video models are "distilled": they make a result in a few steps and take no
negative prompt or CFG, so Advanced shows only Seed (plus Steps for Qwen-Image 2.1). Describe
what you want in plain sentences; for video, say what moves and what can be heard.

**Safety filter on Modal:** for the furry and 3D animation models the switch adds safe-content
words to the negative prompt. The general and video models have no negative prompt, so **the filter
has no effect on them**: nothing filters what they make.

### Top hosted models (fal.ai)

These companies don't release their models, so fal.ai runs them and charges per image. Prices are
fal's, checked in December 2026; see each model's page for the current ones.

| Model | Price | fal.ai page |
|---|---|---|
| **GPT Image 2.5 Flare / Sunburst** (OpenAI) | 1024×1024: Low 0.6¢, Medium 1.3¢, High 5.3¢ (default), Max 21¢. Portrait and landscape cost about a fifth less | [Flare](https://fal.ai/models/openai/gpt-image-2.5/flare/text-to-image), [Sunburst](https://fal.ai/models/openai/gpt-image-2.5/sunburst/text-to-image) |
| **GPT Image 2.6 Flare / Sunburst** (OpenAI) | The same price per token as 2.5 | [Flare](https://fal.ai/models/openai/gpt-image-2.6/flare/text-to-image), [Sunburst](https://fal.ai/models/openai/gpt-image-2.6/sunburst/text-to-image) |
| **Nano Banana 3** (Google) | About 5¢ | [Nano Banana 3](https://fal.ai/models/google/nano-banana-3) |
| **Seedream 5.5** (ByteDance) | 3¢, at 1536×1536 or 1216×2128 | [Seedream 5.5](https://fal.ai/models/bytedance/seedream/v5.5/text-to-image) |
| **FLUX.1 schnell / dev** | schnell about 0.3¢ per megapixel | [schnell](https://fal.ai/models/fal-ai/flux/schnell), [dev](https://fal.ai/models/fal-ai/flux/dev) |

The app's **safety filter** switch only affects FLUX.1 here. The other makers check prompts and
images themselves and sometimes refuse one; the app then shows their message.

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
| `loras.js` | The LoRAs box: looking up Civitai links, your LoRA list, on/off and strength |
| `camera-angle.js` | Notices when a prompt asks for a camera angle (profile, from above, tilted…), and the wording added for each kind of model |
| `two-characters.js` | The Two characters option: its boxes, and the prompts made from them for each kind of model |
| `who-does-what.js` | Reads in the scene which of two characters does what, so that each one's prompt only holds their own actions |
| `swipe.js` | The sideways swipe gesture used to page through images |
| `sw.js` | Service worker: offline start and home-screen install (caches only the app's own files) |
| `manifest.webmanifest`, `icon*.png`, `icon.svg` | Home-screen name and icons |
| `modal_service/app.py` | The GPU server deployed to Modal: downloads the models, generates images and videos, small web API |
| `modal_service/two_characters.py` | Draws each side of a picture from its own character's prompt (furry and 3D animation models) |
| `modal_service/README.md` | Setup steps for the Modal service |
| `.github/workflows/deploy-modal.yml` | GitHub Action that deploys the Modal service and downloads the models |
| `.github/workflows/test-modal.yml` | GitHub Action that makes one test image or video with each model and keeps them for 3 days |

**Adding a provider:** add an object with `id`, `label`, `modes` (which of `furry`, `normal`,
`video` it makes), `describe()`, `defaultSteps()`, `submit()`, `wait()` and `cancel()` (plus
`modelOptions()` if its models differ in sizes or options) to `providers.js`, register it in
`PROVIDERS` and in `PROVIDER_READY` in `app.js`, and add an `<option>` plus its settings fields
(marked `data-provider="<id>"`) in `index.html`. `wait()` returns `{ imageUrl }` or
`{ imageBlob }` for an image, `{ videoBlob, posterBlob }` for a video.

**After changing files:** bump `CACHE_NAME` in `sw.js` so installed copies pick up the change.
