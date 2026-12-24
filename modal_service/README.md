# Your own GPU on Modal

This folder is a small service that runs three kinds of model on [Modal](https://modal.com):

- **Furry**: the furry checkpoints (Lox's Furry Land and others), downloaded from Civitai.
- **Normal**: general-purpose image models from Hugging Face (Qwen-Image 2.1, Z-Image Turbo,
  ERNIE-Image Turbo, FLUX.2 [klein] 4B), and 3D-animation checkpoints from Civitai
  (DynaVision XL, Samaritan 3D Cartoon, TUNIX 3D Pony).
- **Video**: 5-second clips with sound (LTX-2.3, Kandinsky 6 Pro and Lite).

A GPU starts when the app asks for an image or video and shuts down about 30 seconds after the
last one, so you pay only for the seconds it runs. Results aren't rated or blurred by anyone,
and no Buzz is needed.

Everything below can be done on a phone, in a browser.

## One-time setup (about 15 minutes, plus a wait for the downloads)

**1. Create a Modal account.** Go to https://modal.com and sign up (signing in with GitHub is
easiest). The free plan includes a monthly compute credit; check the current amount on
their pricing page.

**2. Make a Modal API token.** On modal.com open **Settings → API Tokens → New Token**. It
shows a **Token ID** (starts with `ak-`) and a **Token Secret** (starts with `as-`). Keep the
page open; the secret is only shown once.

**3. Make an app key.** In the GPU Image app open **Settings**, choose **Modal** as the
provider, tap **Generate key**, then **Copy key**, then **Save**. This key stops anyone
else from using (and spending) your GPU.

**4. Add four secrets on GitHub.** Open
https://github.com/Scryfox/gpu-image-app/settings/secrets/actions and tap
**New repository secret** for each:

| Name | Value |
|---|---|
| `MODAL_TOKEN_ID` | the Token ID from step 2 |
| `MODAL_TOKEN_SECRET` | the Token Secret from step 2 |
| `CIVITAI_TOKEN` | your Civitai API key (used once, to download the model) |
| `APP_KEY` | the key you copied in step 3 |

**5. Deploy.** Open https://github.com/Scryfox/gpu-image-app/actions, choose
**Deploy GPU service to Modal**, tap **Run workflow**. The service is deployed first, then the
models are downloaded into Modal storage. The models box takes `all` (the default), a group
(`furry`, `3d`, `normal`, `video`), or model ids separated by commas, e.g.
`lox-furry-land-v5,z-image-turbo`. Models already downloaded are skipped.

| Group | Size | First download |
|---|---|---|
| `furry` (6 models) | about 7 GB each, 40 GB in all | about 10 minutes |
| `3d` (3 models) | about 7 GB each, 20 GB in all | about 5 minutes |
| `normal` (8 models, `3d` included) | 7–33 GB each, about 170 GB in all | about 30–60 minutes |
| `video` (3 models) | 27–95 GB each, about 200 GB in all | about 1–2 hours |

Modal storage is free up to 1 TiB a month, so `all` (about 420 GB) costs nothing to keep. The
run's summary lists each model as downloaded, already there, or failed; a failed one can be
retried by running the workflow again with its id.

**6. Connect the app.** When the run finishes, open it: the summary shows an address like
`https://yourname--gpu-image-api.us-east.modal.run` (the region part may differ). Paste it into the app under
**Settings → Modal → Service address**, choose the model, and tap **Save**.

## What to expect

- **The very first image** of each model takes a few minutes: Modal builds the software
  image and saves a snapshot of the loaded model. After that, a GPU starts in roughly
  10–30 seconds for the furry and 3D animation models and about a minute for the general
  models, which are bigger.
- **Videos** take about 1–3 minutes from tapping Generate, start-up included (in testing:
  LTX-2.3 and Kandinsky 6 Lite about 70 seconds, Kandinsky 6 Pro about 3 minutes). You can
  close the app while you wait.
- **Images in a row** are fast (about 10–15 seconds each for Furry, a little longer for
  Normal) while the GPU is still on.
- **Long prompts and weights:** prompts can be up to 4000 characters; longer ones are refused
  with a message, not cut. The furry and 3D animation models read the whole prompt in 75-token
  pieces, as on Civitai, and `(word:1.3)`, `(word)` and `[word]` change emphasis. Z-Image and
  FLUX.2 read 1024 tokens, which covers 4000 characters of ordinary English (`MAX_PROMPT_TOKENS`
  in `app.py`).
- **Several images at once:** the images of a batch queue up for the same GPU, one after
  another, so you pay for one start-up instead of several.
- **Busy GPUs:** each kind of model asks for several GPU types in turn, so it isn't stuck
  when one is sold out: furry and 3D animation an L4, then an A10G, then an L40S; general an L40S, then an
  A100 (80 GB), then an H100, except Qwen-Image, which needs 80 GB: an A100 (80 GB), then
  an H100, then an H200; Video an H200, then a B200. If all are busy, the job waits in
  Modal's queue.
- **Cost:** the GPU is billed per second, including the 30 idle seconds after each result.
  Roughly, from Modal's prices: a furry or 3D animation image 1–2¢; a general-model image 3–6¢ on its own, less in a
  row; a video 10–40¢, most of it the start-up. Check modal.com → Usage for real numbers.
- **LoRAs:** the furry and 3D animation models, Z-Image Turbo and FLUX.2 klein 4B take LoRAs from Civitai
  (see the app's README). The service downloads each one the first time it's used, using the
  `CIVITAI_TOKEN` secret, and keeps it in the `gpu-image-models` volume, so that image takes a
  few seconds longer. A warm GPU keeps the last 8 LoRAs loaded. LoRAs whose authors don't allow
  downloads, files over 1.5 GB, and LoRAs made for other models are refused with a message.
- **Safety filter:** with it on, the app adds "nsfw, explicit, suggestive" to the negative
  prompt of the furry and 3D animation models. Turning it off removes that. The general and
  video models take no negative prompt, so the switch doesn't affect them. Nothing else filters the results, so
  follow Modal's terms of service.

## Testing the models

**Test models on Modal** (in the Actions tab) makes one image or video with each model you
name (default `normal,video`), from a fixed prompt, and reports how long each took. The
results are attached to the run as `smoke-test` for 3 days. It uses a little Modal credit:
about $1–2 for all the Normal and Video models. To test LoRAs too, put Civitai version ids
(the `modelVersionId=` number in a LoRA's link) in **loras**, with optional strengths, e.g.
`123456:0.8,789012`: each model gets the ones made for it.

To see how models handle a particular prompt, fill in **prompt** (and **size**, e.g.
`1024x1024`, for quicker images; **negative** and **guidance** for the furry and 3D animation
models) and tick **thumbnails**: a small copy of each image is printed
in the run's log. To compare wordings, put `||` between several prompts, and set **seeds** to
make more than one image of each. The repository is public, so anyone can see that prompt and those copies.

For two characters (furry and 3D animation models), write the prompt as `shared ## left ## right`,
or as `shared ## upper ## lower` with `stacked=1` in **pair_settings**. That box also tries other
settings than those in `two_characters.py`, e.g. `border=0.45`, and `show=1` adds a map of which
character each spot of the picture was given to.

## Changing things

- **Add a furry or 3D animation model:** add it to `FURRY_CHECKPOINTS` or `ANIMATION_CHECKPOINTS`
  in `app.py` (name → Civitai version id), add the same id to `CIVITAI_MODELS` or
  `MODAL_ANIMATION_MODELS` in `providers.js`, then run the workflow with that id.
- **Add a Hugging Face model:** add a `HubModel` to `HUB_MODELS` in `app.py` (repository,
  commit, diffusers pipeline class, `kind` "image" or "video", and its settings), add the
  same id to `MODAL_NORMAL_MODELS` or `MODAL_VIDEO_MODELS` in `providers.js`, then run the
  workflow with that id. It must have a pipeline in the pinned diffusers version.
- **Faster or cheaper:** change the `GPU`, `IMAGE_GPU` or `VIDEO_GPU` lists (first choice
  first) and `IDLE_SECONDS` in `app.py`, then run the workflow again.
- **Redeploy after any change:** run the workflow again. Models already downloaded are skipped.
- **Stop it completely:** on modal.com open Apps → `gpu-image` → Stop. Nothing runs or bills
  while no images are requested, so this is only needed if you're done with it.
