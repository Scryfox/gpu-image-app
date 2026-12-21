# Your own GPU on Modal

This folder is a small service that runs the furry checkpoints (Lox's Furry Land and others)
on [Modal](https://modal.com). A GPU starts when the app asks for an image and shuts down
about 30 seconds after the last one, so you pay only for the seconds it runs. Images
aren't rated or blurred by anyone, and no Buzz is needed.

Everything below can be done on a phone, in a browser.

## One-time setup (about 15 minutes, plus a 10-minute wait)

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
**Deploy GPU service to Modal**, tap **Run workflow**. The models box defaults to `all`:
Lox's Furry Land, Nova Furry XL and Indigo Furry Mix (about 7 GB each). Models already
downloaded are skipped. The first run takes roughly 10 minutes, mostly downloading.

**6. Connect the app.** When the run finishes, open it: the summary shows an address like
`https://yourname--gpu-image-api.us-east.modal.run` (the region part may differ). Paste it into the app under
**Settings → Modal → Service address**, choose the model, and tap **Save**.

## What to expect

- **The very first image** takes a few minutes: Modal builds the software image and saves a
  snapshot of the loaded model. After that, a GPU starts in roughly 10–30 seconds.
- **Images in a row** are fast (about 10–15 seconds each) while the GPU is still on.
- **Long prompts and weights:** the whole prompt is used, however long (it's read in
  75-token pieces, as on Civitai), and `(word:1.3)`, `(word)` and `[word]` change emphasis.
- **Several images at once:** the images of a batch queue up for the same GPU, one after
  another, so you pay for one start-up instead of several.
- **Busy GPUs:** the service asks for an L4 first, then an A10G, then an L40S, so it isn't
  stuck when one type is sold out. If all three are busy, the image waits in Modal's queue.
- **Cost:** the GPU is billed per second, including the 30 idle seconds after each image.
  A single image costs roughly 1–2 cents of Modal credit; images in a row cost less each.
  Check modal.com → Usage for real numbers.
- **Safety filter:** with it on, the app adds "nsfw, explicit, suggestive" to the negative
  prompt. Turning it off removes that. Nothing else filters the images, so follow Modal's
  terms of service.

## Changing things

- **Add a model:** add it to `CHECKPOINTS` in `app.py` (name → Civitai version id), add the
  same id to the app's model list in `providers.js`, then run the workflow with that id.
- **Faster or cheaper:** change the `GPU` list (first choice first) and `IDLE_SECONDS` in
  `app.py`, then run the workflow again.
- **Redeploy after any change:** run the workflow again. Models already downloaded are skipped.
- **Stop it completely:** on modal.com open Apps → `gpu-image` → Stop. Nothing runs or bills
  while no images are requested, so this is only needed if you're done with it.
