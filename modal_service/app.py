"""
GPU Image: Modal service that makes images and short videos on GPUs that start when one is
requested and shut down shortly after.

Each kind of model runs on its own GPU worker:
  Generator            Stable Diffusion XL checkpoints from Civitai: the    L4 / A10G / L40S
                       furry models, and Normal mode's 3D animation models
  ImageGenerator       general-purpose image models from Hugging Face       L40S / A100 / H100
                       (Normal mode)
  LargeImageGenerator  the same, for models that need 80 GB (Qwen)          A100 / H100 / H200
  VideoGenerator       video-with-sound models from Hugging Face            H200 / B200
The checkpoints and two of the general-purpose models also take LoRAs from Civitai.

Other pieces:
  download_models  copies model files into a Modal Volume (run by the deploy workflow)
  api              a small web API the phone app calls (start a job, check it, cancel it)
  smoke_test       makes one test image or video per model, to check a deploy works

The web API is asynchronous so the phone can close the app mid-job and pick the result up later:
  POST /generate          -> {"call_id": "..."}            starts a job, returns at once
  GET  /result/{call_id}  -> {"status": "pending", ...}     while waiting
                          -> {"status": "done", "image": "<base64 JPEG>", "seed": 123}
                          -> {"status": "done", "video": "<base64 MP4>", "poster": "<base64 JPEG>",
                              "seed": 123}                 for video models
  POST /cancel/{call_id}  -> {"cancelled": true}
  GET  /models            -> {"models": [...]}             which models are installed

Every request needs the header "Authorization: Bearer <APP_KEY>", where APP_KEY is stored in the
Modal secret "gpu-image-app-key". Deploy with the GitHub Actions workflow in
.github/workflows/deploy-modal.yml (see modal_service/README.md).

Privacy: this repository is public and so are its Actions logs. Nothing here prints prompts, and
library warnings that could quote them are silenced.
"""

import base64
import io
import json
import os
import re
import secrets
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Annotated

import modal

# --------------------------------------------------------------------------------------------
# Settings
# --------------------------------------------------------------------------------------------

APP_NAME = "gpu-image"

# Stable Diffusion XL checkpoints from Civitai, by the ids the phone app uses. Values are
# Civitai model *version* ids.
FURRY_CHECKPOINTS = {
    "lox-furry-land-v5": 2820070,    # https://civitai.com/models/1977081 by DrLox
    "nova-furry-xl-v18": 2943166,    # https://civitai.com/models/503815 by Crody
    "indigo-furry-mix-xl": 2766259,  # https://civitai.com/models/579632 by indigowing
    "nova-kemono-xl-v8": 2765021,    # https://civitai.com/models/1641408 by Crody
    "nova-animal-xl-v12": 2814977,   # https://civitai.com/models/784543 by Crody
    "furrytoonmix-xl-v3b": 3209518,  # https://civitai.com/models/97479 by Epitaph
}
# 3D-animation-style characters (in the app's Normal mode).
ANIMATION_CHECKPOINTS = {
    "dynavision-xl-v061": 297740,       # https://civitai.com/models/122606 by socalguitarist
    "samaritan-3d-cartoon-v4": 144566,  # https://civitai.com/models/81270 by PromptSharingSamaritan
    "tunix-3d-pony-v1": 621563,         # https://civitai.com/models/558362 by ZyloO
}
CHECKPOINTS = {**FURRY_CHECKPOINTS, **ANIMATION_CHECKPOINTS}
DEFAULT_MODEL = "lox-furry-land-v5"


@dataclass(frozen=True)
class HubModel:
    """A model kept on Hugging Face in diffusers' folder layout ("Normal" and "Video" modes)."""

    repo: str        # Hugging Face repository
    revision: str    # exact commit, so a later change to the repository can't break the service
    pipeline: str    # the diffusers pipeline class that runs it
    kind: str        # "image" or "video"
    # Pipeline arguments fixed for this model: its recommended steps and guidance. These are
    # distilled ("turbo") models that are trained for exactly these values.
    settings: dict = field(default_factory=dict)
    # True if the app's Steps box applies (only for models that aren't distilled).
    user_steps: bool = False
    # Repository files that aren't needed, such as a second copy of the weights in another format.
    skip: tuple[str, ...] = ()
    # True if it needs an 80 GB GPU: weights plus working memory at its full size don't fit in
    # an L40S's 48 GB. Such image models run on LargeImageGenerator.
    large: bool = False
    # The LoRA family (see LORA_FAMILIES) whose Civitai LoRAs fit this model; None: no LoRAs.
    lora_family: str | None = None


# diffusers cuts Z-Image and FLUX.2 prompts at 512 tokens (about 350-400 words) without saying
# so. Both can read more; this covers the longest prompt the API accepts (4000 characters) in
# ordinary English. The other models here read the whole prompt already.
MAX_PROMPT_TOKENS = 1024

HUB_MODELS = {
    # ---- Normal: general-purpose image models, all free to download (no account needed) ----
    # Qwen-Image 2.1 (Alibaba, Sept 2026): the top-ranked open image model on LMArena in late
    # 2026. Native resolution is about 2048x2048. Licence: Qwen Research License.
    "qwen-image-2.1-turbo": HubModel(
        repo="Qwen/Qwen-Image-2.1-Turbo", revision="fc13ba1986fcb905854dc8de2f52eee395f49b5b",
        pipeline="QwenImage21Pipeline", kind="image",
        # The checkpoint brings its own 8-step schedule; no classifier-free guidance.
        settings={"use_kv_cache": True},
        large=True,  # 32 GB of weights plus 2048-pixel working memory overflow 48 GB
    ),
    "qwen-image-2.1": HubModel(
        repo="Qwen/Qwen-Image-2.1", revision="d26bb61231c349cf6b7896fa83353113880e1ba3",
        pipeline="QwenImage21Pipeline", kind="image",
        settings={"use_kv_cache": True},  # sampled without guidance, as its authors intend
        user_steps=True,                  # 40 by default (the app sends it)
        large=True,
    ),
    # Z-Image Turbo (Alibaba Tongyi, Nov 2025): fast and strong at photographs. Apache 2.0.
    "z-image-turbo": HubModel(
        repo="Tongyi-MAI/Z-Image-Turbo", revision="f332072aa78be7aecdf3ee76d5c247082da564a6",
        pipeline="ZImagePipeline", kind="image",
        # 9 steps = 8 model passes. Prompt length: see MAX_PROMPT_TOKENS.
        settings={"num_inference_steps": 9, "guidance_scale": 0.0, "max_sequence_length": MAX_PROMPT_TOKENS},
        lora_family="zimageturbo",
    ),
    # ERNIE-Image Turbo (Baidu, Apr 2026): rewrites short prompts with its own prompt
    # enhancer ("pe") before drawing. Apache 2.0.
    "ernie-image-turbo": HubModel(
        repo="baidu/ERNIE-Image-Turbo", revision="bc68c81e2a1730a394d5fc9fae70713dee940140",
        pipeline="ErnieImagePipeline", kind="image",
        settings={"num_inference_steps": 8, "guidance_scale": 1.0, "use_pe": True},
    ),
    # FLUX.2 [klein] 4B (Black Forest Labs, Jan 2026): small and very fast. Apache 2.0.
    "flux2-klein-4b": HubModel(
        repo="black-forest-labs/FLUX.2-klein-4B", revision="e7b7dc27f91deacad38e78976d1f2b499d76a294",
        pipeline="Flux2KleinPipeline", kind="image",
        settings={"num_inference_steps": 4, "guidance_scale": 1.0, "max_sequence_length": MAX_PROMPT_TOKENS},
        skip=("flux-2-klein-4b.safetensors",),  # single-file copy of the transformer folder
        lora_family="flux2-klein-4b",
    ),
    # ---- Video: 5-second clips with sound ----
    # LTX-2.3 distilled (Lightricks, Mar 2026, packaged by the diffusers team): 8 steps.
    "ltx-2.3-fast": HubModel(
        repo="diffusers/LTX-2.3-Distilled-Diffusers", revision="432e0d3c2d1769aaa4d295f9243f7062bf6b47ee",
        pipeline="LTX2Pipeline", kind="video",
    ),
    # Kandinsky 6.0 (Kandinsky Lab, Sept 2026), distilled to 10 steps. MIT licence.
    "kandinsky-6-pro": HubModel(
        repo="kandinskylab/Kandinsky-6.0-Pro-distill-5s-Diffusers",
        revision="80d5e6c7f646c5f512b684e2da0765618d805894",
        pipeline="Kandinsky6TI2VAPipeline", kind="video",
    ),
    "kandinsky-6-lite": HubModel(
        repo="kandinskylab/Kandinsky-6.0-Lite-distill-5s-Diffusers",
        revision="4c487e8b4aeeb9059e5a77905aa2ddb59ec28f81",
        pipeline="Kandinsky6TI2VAPipeline", kind="video",
    ),
}

# Model groups the workflows accept in their "models" box, besides single ids.
MODEL_GROUPS = {
    "furry": list(FURRY_CHECKPOINTS),
    "3d": list(ANIMATION_CHECKPOINTS),
    "normal": [m for m, spec in HUB_MODELS.items() if spec.kind == "image"] + list(ANIMATION_CHECKPOINTS),
    "video": [m for m, spec in HUB_MODELS.items() if spec.kind == "video"],
}
MODEL_GROUPS["all"] = MODEL_GROUPS["furry"] + MODEL_GROUPS["normal"] + MODEL_GROUPS["video"]

# Videos: 5 seconds at 24 frames per second (the Kandinsky models are trained for exactly this).
VIDEO_FPS = 24
VIDEO_FRAMES = 5 * VIDEO_FPS + 1  # these models need a multiple of 8, plus 1

# GPU choice, in order of preference. Modal uses the first type with a free machine, so a busy
# GPU type doesn't leave jobs stuck in a queue.
#   Checkpoints (7 GB):     L4 is cheapest per second; a 1024x1024 28-step image takes ~10-15 s.
#   Normal (16-33 GB):      L40S has 48 GB; A100 80 GB and H100 are fallbacks.
#   Video (27-80 GB):       H200 has 141 GB, enough to keep a whole video model on the GPU.
GPU = ["L4", "A10G", "L40S"]
IMAGE_GPU = ["L40S", "A100-80GB", "H100"]
LARGE_IMAGE_GPU = ["A100-80GB", "H100", "H200"]  # 80 GB or more, for HubModel(large=True)
VIDEO_GPU = ["H200", "B200"]
# How long a GPU stays on after the last job, in case another follows. Billed while idle,
# so keep it short for occasional single images.
IDLE_SECONDS = 30

# Web pages allowed to call the API from a browser.
ALLOWED_ORIGINS = [
    "https://scryfox.github.io",
    "http://localhost:8765",  # local testing
]

MODELS_DIR = Path("/models")
HUB_DIR = MODELS_DIR / "hub"   # one diffusers folder per Hugging Face model
COMPLETE_MARKER = ".download-complete"
models_volume = modal.Volume.from_name("gpu-image-models", create_if_missing=True)
progress = modal.Dict.from_name("gpu-image-progress", create_if_missing=True)

app = modal.App(APP_NAME)

# --------------------------------------------------------------------------------------------
# Container images
# --------------------------------------------------------------------------------------------

# Checkpoint worker. peft lets diffusers load LoRAs.
gpu_image = (
    modal.Image.debian_slim(python_version="3.12")
    .pip_install(
        "torch==2.15.0",
        "diffusers==0.43.0",
        "transformers==5.26.0",
        "accelerate==1.16.0",
        "safetensors==0.8.0",
        "pillow==13.0.0",
        "peft==0.22.0",
    )
    # Long prompts and (word:1.2) weights; see prompt_encoding.py.
    .add_local_file(Path(__file__).parent / "prompt_encoding.py", "/root/prompt_encoding.py")
    .add_local_file(Path(__file__).parent / "two_characters.py", "/root/two_characters.py")
)

# Normal and Video workers: the same libraries plus what the newer models need.
hub_image = (
    modal.Image.debian_slim(python_version="3.12")
    .pip_install(
        "torch==2.15.0",
        "torchvision==0.29.2",  # the image processors of the Qwen vision-language text encoders
        "diffusers==0.43.0",
        "transformers==5.26.0",
        "accelerate==1.16.0",
        "safetensors==0.8.0",
        "pillow==13.0.0",
        "av==19.1.0",           # writes MP4 files with H.264 video and AAC sound
        "peft==0.22.0",         # lets diffusers load LoRAs
    )
)

download_image = modal.Image.debian_slim(python_version="3.12").pip_install(
    "huggingface_hub==2.8.0",
    "hf_xet==1.8.2",  # Hugging Face's fast transfer backend
)

web_image = modal.Image.debian_slim(python_version="3.12").pip_install("fastapi[standard]==0.165.2")


# --------------------------------------------------------------------------------------------
# Shared helpers (run inside the containers)
# --------------------------------------------------------------------------------------------

def hub_model_dir(model_id: str) -> Path:
    return HUB_DIR / model_id


def is_installed(model_id: str) -> bool:
    """Whether a model's files are fully in the volume (as seen by this container right now)."""
    if model_id in CHECKPOINTS:
        path = MODELS_DIR / f"{model_id}.safetensors"
        return path.exists() and path.stat().st_size > 1_000_000_000
    if model_id in HUB_MODELS:
        # Written last by download_model, so a half-finished download doesn't count.
        return (hub_model_dir(model_id) / COMPLETE_MARKER).exists()
    return False


def resolve_models(models: str) -> list[str]:
    """Turns the workflow's "models" text (ids and group names, comma-separated) into model ids."""
    wanted: list[str] = []
    for name in (part.strip() for part in models.split(",")):
        if not name:
            continue
        ids = MODEL_GROUPS.get(name, [name])
        for model_id in ids:
            if model_id not in CHECKPOINTS and model_id not in HUB_MODELS:
                known = ", ".join([*MODEL_GROUPS, *CHECKPOINTS, *HUB_MODELS])
                raise ValueError(f"Unknown model '{model_id}'. Known: {known}")
            if model_id not in wanted:
                wanted.append(model_id)
    return wanted


def quiet_libraries():
    """Libraries' warnings can quote prompt text (e.g. "input was truncated"); keep prompts out of the logs."""
    from diffusers.utils import logging as diffusers_logging
    from transformers.utils import logging as transformers_logging

    diffusers_logging.set_verbosity_error()
    transformers_logging.set_verbosity_error()


# A1111-style syntax the SDXL checkpoints understand but the others would read as literal text.
_WEIGHTED = re.compile(r"\(([^()]*?):\s*[0-9.]+\)")  # (word:1.2) -> word
_BREAK = re.compile(r"[\s,]*\bBREAK\b[\s,]*")  # with any commas around it


def plain_prompt(prompt: str) -> str:
    """Prompt text for models without A1111 syntax: drops weights, BREAK and bracket escapes."""
    text = _WEIGHTED.sub(r"\1", prompt)
    text = _BREAK.sub(", ", text)
    return text.replace("\\(", "(").replace("\\)", ")").strip(" ,")


def progress_reporter(call_id: str, steps: int):
    """A diffusers step callback that publishes "step N of M" for the app's progress line."""
    progress.put(call_id, {"stage": "running", "step": 0, "steps": steps})

    def report_step(pipe, step, timestep, kwargs):
        # Every few steps at most: each write is a network call.
        if steps <= 12 or step % 4 == 0:
            progress.put(call_id, {"stage": "running", "step": step + 1, "steps": steps})
        return kwargs

    return report_step


def jpeg_base64(image, quality: int = 92) -> str:
    buffer = io.BytesIO()
    image.convert("RGB").save(buffer, format="JPEG", quality=quality)
    return base64.b64encode(buffer.getvalue()).decode("ascii")


def load_hub_pipeline(model_id: str, **kwargs):
    """Loads a Hugging Face model's diffusers pipeline from the volume, in bfloat16."""
    import diffusers
    import torch

    if not is_installed(model_id):
        raise FileNotFoundError(f"Model '{model_id}' isn't downloaded. Run the deploy workflow with it.")
    pipeline_class = getattr(diffusers, HUB_MODELS[model_id].pipeline)
    pipe = pipeline_class.from_pretrained(str(hub_model_dir(model_id)), torch_dtype=torch.bfloat16, **kwargs)
    pipe.set_progress_bar_config(disable=True)  # keeps the logs readable
    return pipe


# --------------------------------------------------------------------------------------------
# Downloads: copy model files into the volume (run by the deploy workflow)
# --------------------------------------------------------------------------------------------

@app.function(
    image=download_image,
    volumes={MODELS_DIR: models_volume},
    secrets=[modal.Secret.from_name("gpu-image-civitai")],
    timeout=3 * 60 * 60,  # the biggest video model is about 95 GB
)
def download_model(model_id: str) -> str:
    """Downloads one model into the volume unless it's already there. Returns a status line."""
    if is_installed(model_id):
        return f"{model_id}: already downloaded"
    started = time.monotonic()
    if model_id in CHECKPOINTS:
        download_checkpoint(model_id)
    else:
        download_from_hub(model_id)
    models_volume.commit()
    return f"{model_id}: downloaded in {(time.monotonic() - started) / 60:.0f} min"


def download_checkpoint(model_id: str):
    """A Stable Diffusion XL checkpoint: one .safetensors file from Civitai."""
    token = os.environ["CIVITAI_TOKEN"]
    target = MODELS_DIR / f"{model_id}.safetensors"
    url = f"https://civitai.com/api/download/models/{CHECKPOINTS[model_id]}?token={token}"
    partial = target.with_suffix(".part")
    request = urllib.request.Request(url, headers={"User-Agent": "gpu-image-modal"})
    with urllib.request.urlopen(request) as response, open(partial, "wb") as out:
        while chunk := response.read(16 * 1024 * 1024):
            out.write(chunk)
    partial.rename(target)


def download_from_hub(model_id: str):
    """A Hugging Face model: its diffusers folder, at the pinned revision."""
    from huggingface_hub import snapshot_download

    spec = HUB_MODELS[model_id]
    target = hub_model_dir(model_id)
    snapshot_download(
        repo_id=spec.repo,
        revision=spec.revision,
        local_dir=str(target),
        # Pictures, docs and duplicate weight files aren't needed to run the model.
        ignore_patterns=["*.md", "assets/*", "*.png", "*.jpg", "*.jpeg", "*.webp", "*.gif", "*.mp4",
                         *spec.skip],
    )
    (target / COMPLETE_MARKER).write_text(spec.revision)


@app.local_entrypoint()
def download_models(models: str = "all"):
    """
    Downloads models in parallel, one container each. `models` is comma-separated ids or groups:
    "all", "furry", "3d", "normal" (includes "3d") or "video". Models already in the volume are skipped.
    """
    wanted = resolve_models(models)
    print(f"Checking {len(wanted)} models: {', '.join(wanted)}")
    failures = 0
    for model_id, result in zip(wanted, download_model.map(wanted, return_exceptions=True)):
        if isinstance(result, Exception):
            failures += 1
            print(f"{model_id}: FAILED: {type(result).__name__}: {result}")
        else:
            print(result)
    if failures:
        raise SystemExit(f"{failures} model(s) failed to download; run the workflow again to retry them.")


# --------------------------------------------------------------------------------------------
# LoRAs: small add-on files from Civitai that teach a model a character, style or concept.
# The SDXL checkpoints and two general-purpose models take them. Each is downloaded the first time
# it's used and kept in the volume, so later images don't wait for it.
# --------------------------------------------------------------------------------------------

LORA_DIR = MODELS_DIR / "loras"
MAX_LORAS = 5                 # per image

# Which Civitai LoRAs fit which models. A LoRA's AIR id names its ecosystem
# ("urn:air:<ecosystem>:lora:..."); where one ecosystem covers models of different sizes, its
# base model must match too. The checkpoints take the "sdxl" family; the other models name
# theirs in HubModel.lora_family.
LORA_FAMILIES = {
    "sdxl": ("sdxl", None),                                  # SDXL, Pony, Illustrious, NoobAI...
    "zimageturbo": ("zimageturbo", {"ZImageTurbo"}),
    "flux2-klein-4b": ("flux2", {"Flux.2 Klein 4B"}),        # not the bigger FLUX.2 models
}
MAX_LORA_MB = 1500            # a bigger file isn't a LoRA (or isn't worth the wait)
LORA_TYPES = {"LORA", "LoCon", "DoRA"}  # Civitai's names for LoRA-style add-ons
LORAS_KEPT_ON_GPU = 8         # a warm GPU keeps this many loaded before dropping the oldest


class LoraError(ValueError):
    """A LoRA that can't be used; the message is shown in the app as it is."""


def lora_path(version_id: int, family: str) -> Path:
    """Where a LoRA is kept: in a folder per family, so a file is only ever used with its kind of model."""
    return LORA_DIR / family / f"{version_id}.safetensors"


def lora_family_of(air: str, base_model: str) -> str | None:
    """The family (LORA_FAMILIES key) of a Civitai LoRA, from its AIR id and base model."""
    ecosystem = air.split(":")[2] if air.count(":") >= 3 else ""
    for family, (family_ecosystem, base_models) in LORA_FAMILIES.items():
        if ecosystem == family_ecosystem and (base_models is None or base_model in base_models):
            return family
    return None


def lora_family_for(model_id: str) -> str | None:
    """The LoRA family a model takes, or None if it takes no LoRAs."""
    if model_id in CHECKPOINTS:
        return "sdxl"
    return HUB_MODELS[model_id].lora_family


def civitai_request(url: str) -> urllib.request.Request:
    """An API request to Civitai, with the token (if any) in a header."""
    headers = {"User-Agent": "gpu-image-modal"}
    if token := os.environ.get("CIVITAI_TOKEN"):
        headers["Authorization"] = f"Bearer {token}"
    return urllib.request.Request(url, headers=headers)


def civitai_download_request(download_url: str) -> urllib.request.Request:
    """
    A file download from Civitai. The token goes in the link, as for the checkpoints: Civitai
    redirects downloads to its file storage, and a token sent as a header would be passed on
    there too, which some of that storage refuses (HTTP 400). Error messages never show the link.
    """
    if token := os.environ.get("CIVITAI_TOKEN"):
        parts = urllib.parse.urlsplit(download_url)
        query = urllib.parse.urlencode(urllib.parse.parse_qsl(parts.query) + [("token", token)])
        download_url = urllib.parse.urlunsplit(parts._replace(query=query))
    return urllib.request.Request(download_url, headers={"User-Agent": "gpu-image-modal"})


def civitai_version_info(version_id: int) -> dict:
    """A LoRA version's details from Civitai's public API, or a LoraError the app can show."""
    url = f"https://civitai.com/api/v1/model-versions/{version_id}"
    try:
        with urllib.request.urlopen(civitai_request(url), timeout=30) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        if error.code == 404:
            raise LoraError(f"Civitai has no LoRA version {version_id} (it may have been removed).") from None
        raise LoraError(f"Civitai couldn't look up LoRA version {version_id} (HTTP {error.code}). Try again shortly.") from None
    except (urllib.error.URLError, TimeoutError):
        raise LoraError("Couldn't reach Civitai to fetch a LoRA. Try again shortly.") from None


def fetch_lora(version_id: int, family: str) -> Path:
    """
    Returns the LoRA's file in the volume, downloading it first if needed. Before downloading,
    checks on Civitai that it's a LoRA of the given family (see LORA_FAMILIES) that its author
    lets people download.
    """
    path = lora_path(version_id, family)
    if path.exists():
        return path

    info = civitai_version_info(version_id)
    model = info.get("model") or {}
    name = model.get("name") or f"LoRA version {version_id}"
    if model.get("type") not in LORA_TYPES:
        raise LoraError(f"\"{name}\" isn't a LoRA (Civitai lists it as {model.get('type')}).")
    if lora_family_of(str(info.get("air", "")), str(info.get("baseModel", ""))) != family:
        raise LoraError(f"\"{name}\" is made for {info.get('baseModel')}, so it won't work with this model.")
    if info.get("usageControl", "Download") != "Download":
        raise LoraError(f"\"{name}\" can only be used on Civitai's own generator: its author doesn't allow downloads.")
    files = [f for f in info.get("files", [])
             if f.get("type") == "Model" and (f.get("metadata") or {}).get("format") == "SafeTensor"]
    if not files:
        raise LoraError(f"\"{name}\" has no .safetensors file to download.")
    file = next((f for f in files if f.get("primary")), files[0])
    if file.get("sizeKB", 0) > MAX_LORA_MB * 1024:
        raise LoraError(f"\"{name}\" is {file['sizeKB'] / 1024:.0f} MB, too big for a LoRA.")

    # Downloaded to a temporary name first, so a broken download is never taken for the file.
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_name(f"{version_id}.{secrets.token_hex(4)}.part")
    limit = MAX_LORA_MB * 1024 * 1024
    try:
        with urllib.request.urlopen(civitai_download_request(file["downloadUrl"]), timeout=60) as response, \
                open(partial, "wb") as out:
            while chunk := response.read(8 * 1024 * 1024):
                out.write(chunk)
                if out.tell() > limit:
                    raise LoraError(f"\"{name}\" is bigger than {MAX_LORA_MB} MB, too big for a LoRA.")
        partial.rename(path)
    except urllib.error.HTTPError as error:
        raise LoraError(f"Civitai refused to send \"{name}\" (HTTP {error.code}). It may need you to "
                        "accept its terms on its Civitai page, or the CIVITAI_TOKEN secret may be out of date.") from None
    except (urllib.error.URLError, TimeoutError):
        raise LoraError(f"The download of \"{name}\" from Civitai broke off. Try again.") from None
    finally:
        partial.unlink(missing_ok=True)  # still there only if the download failed
    models_volume.commit()  # so the other workers find it too
    return path


def apply_loras(pipe, loaded: list[str], loras: list[dict], family: str):
    """
    Makes exactly these LoRAs ({"version_id", "strength"}) apply to the pipeline's next image;
    an empty list turns LoRAs off. `loaded` is the worker's list of adapter names on the GPU,
    least recently used first: LoRAs stay loaded for later images, up to LORAS_KEPT_ON_GPU.
    """
    if not loras:
        if loaded:
            pipe.disable_lora()
        return

    names = []
    for lora in loras:
        name = f"lora_{lora['version_id']}"
        if name in loaded:
            loaded.remove(name)
        else:
            path = fetch_lora(lora["version_id"], family)
            try:
                pipe.load_lora_weights(str(path), adapter_name=name)
            except Exception as error:
                try:
                    pipe.delete_adapters(name)  # drop anything half-loaded
                except Exception:
                    pass
                raise LoraError(f"LoRA version {lora['version_id']} couldn't be loaded "
                                f"(its file format isn't supported): {error}") from None
        loaded.append(name)  # now the most recently used
        names.append(name)

    # Keep only the most recently used few, so GPU memory doesn't fill up.
    stale = [n for n in loaded[:-LORAS_KEPT_ON_GPU] if n not in names]
    if stale:
        pipe.delete_adapters(stale)
        loaded[:] = [n for n in loaded if n not in stale]

    pipe.enable_lora()
    pipe.set_adapters(names, adapter_weights=[lora["strength"] for lora in loras])


# --------------------------------------------------------------------------------------------
# Checkpoint worker: Stable Diffusion XL checkpoints (furry and 3D animation)
# --------------------------------------------------------------------------------------------

@app.cls(
    image=gpu_image,
    gpu=GPU,
    volumes={MODELS_DIR: models_volume},
    scaledown_window=IDLE_SECONDS,
    timeout=10 * 60,
    # One GPU per model at most: the images of a batch queue up for the same warm GPU
    # instead of each paying for its own cold start and idle time.
    max_containers=1,
    # Saves the container after loading the model into memory, so later cold starts skip that.
    enable_memory_snapshot=True,
    secrets=[modal.Secret.from_name("gpu-image-civitai")],  # to download LoRAs
)
class Generator:
    model_id: str = modal.parameter(default=DEFAULT_MODEL)

    @modal.enter(snap=True)
    def load_to_memory(self):
        """Runs once, then is captured in the snapshot: read the checkpoint into CPU memory."""
        import torch
        from diffusers import EulerAncestralDiscreteScheduler, StableDiffusionXLPipeline

        quiet_libraries()
        path = MODELS_DIR / f"{self.model_id}.safetensors"
        if not path.exists():
            raise FileNotFoundError(f"Model '{self.model_id}' isn't downloaded. Run the deploy workflow with it.")
        self.pipe = StableDiffusionXLPipeline.from_single_file(str(path), torch_dtype=torch.float16)
        # Euler Ancestral with the "Normal" schedule, as the model authors recommend and Civitai
        # uses. "linspace" spacing starts from pure noise like ComfyUI/A1111's Normal schedule;
        # diffusers' default ("leading") starts a little later, which can wash out the style.
        self.pipe.scheduler = EulerAncestralDiscreteScheduler.from_config(
            self.pipe.scheduler.config, timestep_spacing="linspace",
        )
        self.pipe.set_progress_bar_config(disable=True)  # keeps the logs readable
        # LoRA adapter names loaded on the GPU, least recently used first.
        self.loaded_loras: list[str] = []

    @modal.enter(snap=False)
    def move_to_gpu(self):
        """Runs on every start, after the snapshot is restored."""
        self.pipe.to("cuda")

    @modal.method()
    def generate(self, prompt: str, negative_prompt: str, width: int, height: int,
                 steps: int, guidance: float, seed: int, loras: list | None = None,
                 characters: list | None = None, pair_settings: dict | None = None) -> dict:
        """
        One image. `characters` makes a picture of two: [left prompt, right prompt], each for its
        own side, with `prompt` shared by both. `pair_settings` are options of two_characters()
        (see there): {"stacked": True} for [upper prompt, lower prompt] instead. For tests,
        {"show": 1} adds a map of who owns what next to the image.
        """
        import sys
        from contextlib import nullcontext

        import torch

        # These two files are added to the container at /root (see gpu_image above).
        if "/root" not in sys.path:
            sys.path.insert(0, "/root")
        from prompt_encoding import encode_prompts
        from two_characters import two_characters

        call_id = modal.current_function_call_id()
        # Before encoding the prompt: a LoRA can change the text encoders too.
        apply_loras(self.pipe, self.loaded_loras, loras or [], "sdxl")
        report_step = progress_reporter(call_id, steps)

        # The whole prompt, however long, with (word:1.2) weights, read from the text encoders'
        # penultimate layer: the same as Civitai's "clip skip 2" (diffusers' clip_skip must stay
        # unset for that; clip_skip=1 would skip one layer more).
        embeds = encode_prompts(self.pipe, prompt, negative_prompt)
        drawing = nullcontext()
        if characters:
            first, second = (encode_prompts(self.pipe, text, "")["prompt_embeds"] for text in characters)
            pair_settings = dict(pair_settings or {})
            show_owners = pair_settings.pop("show", 0)
            drawing = two_characters(self.pipe, first, second, width, height, **pair_settings)

        with drawing as owners:
            image = self.pipe(
                **embeds,
                width=width,
                height=height,
                num_inference_steps=steps,
                guidance_scale=guidance,
                generator=torch.Generator("cuda").manual_seed(seed),
                callback_on_step_end=report_step,
            ).images[0]
        if characters and show_owners:
            image = owners.shown_beside(image)

        progress.pop(call_id, None)
        return {"image": jpeg_base64(image, quality=95), "seed": seed}


# --------------------------------------------------------------------------------------------
# Normal workers: general-purpose image models from Hugging Face
#
# HubImageWorker holds the code; ImageGenerator and LargeImageGenerator run it on different
# GPUs (Modal finds the methods and the model_id parameter through inheritance).
# --------------------------------------------------------------------------------------------

# Everything about the two image workers except their GPUs.
IMAGE_WORKER_OPTIONS = dict(
    image=hub_image,
    volumes={MODELS_DIR: models_volume},
    scaledown_window=IDLE_SECONDS,
    timeout=10 * 60,
    max_containers=1,  # one GPU per model, as for the checkpoint worker
    # The snapshot holds the model in CPU memory (up to ~33 GB), so reserve room for it.
    memory=48 * 1024,
    enable_memory_snapshot=True,
    secrets=[modal.Secret.from_name("gpu-image-civitai")],  # to download LoRAs
)


class HubImageWorker:
    """Loads one Hugging Face image model and makes images with it (not deployed by itself)."""

    model_id: str = modal.parameter()

    @modal.enter(snap=True)
    def load_to_memory(self):
        """Runs once, then is captured in the snapshot: read the model into CPU memory."""
        quiet_libraries()
        self.pipe = load_hub_pipeline(self.model_id)
        self.loaded_loras: list[str] = []  # LoRA adapter names on the GPU, least recently used first

    @modal.enter(snap=False)
    def move_to_gpu(self):
        """Runs on every start, after the snapshot is restored."""
        self.pipe.to("cuda")

    @modal.method()
    def generate(self, prompt: str, width: int, height: int, steps: int, seed: int,
                 loras: list | None = None) -> dict:
        import torch

        spec = HUB_MODELS[self.model_id]
        if spec.lora_family:
            apply_loras(self.pipe, self.loaded_loras, loras or [], spec.lora_family)
        elif loras:
            raise LoraError("This model doesn't take LoRAs.")
        args = dict(spec.settings)
        if spec.user_steps:
            args["num_inference_steps"] = steps
        # Steps shown in the app's progress line. Qwen-Image 2.1 Turbo brings its own schedule
        # ("sample_sigmas" in its config), one step per value.
        own_schedule = getattr(self.pipe.config, "sample_sigmas", None) or []
        shown_steps = args.get("num_inference_steps") or len(own_schedule) or steps

        call_id = modal.current_function_call_id()
        image = self.pipe(
            prompt=plain_prompt(prompt),
            width=width,
            height=height,
            generator=torch.Generator("cuda").manual_seed(seed),
            callback_on_step_end=progress_reporter(call_id, shown_steps),
            **args,
        ).images[0]

        progress.pop(call_id, None)
        return {"image": jpeg_base64(image), "seed": seed}


@app.cls(gpu=IMAGE_GPU, **IMAGE_WORKER_OPTIONS)
class ImageGenerator(HubImageWorker):
    """Normal image models that fit in 48 GB."""


@app.cls(gpu=LARGE_IMAGE_GPU, **IMAGE_WORKER_OPTIONS)
class LargeImageGenerator(HubImageWorker):
    """Normal image models that need an 80 GB GPU (HubModel.large)."""


# --------------------------------------------------------------------------------------------
# Video worker: video-with-sound models from Hugging Face
# --------------------------------------------------------------------------------------------

@app.cls(
    image=hub_image,
    gpu=VIDEO_GPU,
    volumes={MODELS_DIR: models_volume},
    scaledown_window=IDLE_SECONDS,
    timeout=20 * 60,
    max_containers=1,
    # Video models are up to ~80 GB; they load straight onto the GPU (no memory snapshot, which
    # would need as much CPU memory), so a cold start takes a few minutes.
    memory=32 * 1024,
)
class VideoGenerator:
    model_id: str = modal.parameter()

    @modal.enter()
    def load(self):
        quiet_libraries()
        self.pipe = load_hub_pipeline(self.model_id, device_map="cuda")

    @modal.method()
    def generate(self, prompt: str, width: int, height: int, seed: int) -> dict:
        import tempfile

        import torch
        from diffusers.utils import encode_video
        from PIL import Image

        call_id = modal.current_function_call_id()
        generator = torch.Generator("cuda").manual_seed(seed)
        text = plain_prompt(prompt)

        if HUB_MODELS[self.model_id].pipeline == "LTX2Pipeline":
            from diffusers.pipelines.ltx2.utils import DISTILLED_SIGMA_VALUES

            # The distilled LTX checkpoint is trained for this 8-step schedule with every kind
            # of guidance off, so each step is a single model pass.
            video, audio = self.pipe(
                prompt=text,
                width=width,
                height=height,
                num_frames=VIDEO_FRAMES,
                frame_rate=float(VIDEO_FPS),
                num_inference_steps=len(DISTILLED_SIGMA_VALUES),
                sigmas=DISTILLED_SIGMA_VALUES,
                guidance_scale=1.0, audio_guidance_scale=1.0,
                stg_scale=0.0, audio_stg_scale=0.0,
                modality_scale=1.0, audio_modality_scale=1.0,
                guidance_rescale=0.0, audio_guidance_rescale=0.0,
                generator=generator,
                callback_on_step_end=progress_reporter(call_id, len(DISTILLED_SIGMA_VALUES)),
                output_type="np",
                return_dict=False,
            )
            frames = video[0]                       # (frames, height, width, 3), values 0..1
            sound = audio[0].float().cpu()
            sample_rate = self.pipe.vocoder.config.output_sampling_rate
            poster = Image.fromarray((frames[0] * 255).round().astype("uint8"))
        else:  # Kandinsky6TI2VAPipeline: the distilled "5s" checkpoints use 10 steps, no guidance
            steps = 10
            output = self.pipe(
                prompt=text,
                width=width,
                height=height,
                num_frames=VIDEO_FRAMES,
                num_inference_steps=steps,
                guidance_scale=1.0,
                generator=generator,
                callback_on_step_end=progress_reporter(call_id, steps),
            )
            frames = output.frames[0]               # a list of PIL images
            sound = output.audio[0][None].float().cpu()
            sample_rate = self.pipe.audio_sample_rate
            poster = frames[0]

        progress.put(call_id, {"stage": "encoding"})
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "video.mp4")
            encode_video(frames, fps=VIDEO_FPS, output_path=path, audio=sound, audio_sample_rate=sample_rate)
            video_bytes = Path(path).read_bytes()

        progress.pop(call_id, None)
        return {
            "video": base64.b64encode(video_bytes).decode("ascii"),
            "poster": jpeg_base64(poster, quality=85),
            "seed": seed,
        }


# --------------------------------------------------------------------------------------------
# The web API the phone calls
# --------------------------------------------------------------------------------------------

# Size limits per worker: (largest side, pixels in total, side must be a multiple of).
SIZE_LIMITS = {
    "checkpoint": (1536, 1536 * 1536, 8),
    "image": (2752, 2752 * 1536, 32),  # Qwen-Image 2.1's largest preset is 2752x1536
    "video": (1280, 1280 * 720, 32),
}


def worker_kind(model_id: str) -> str:
    """"checkpoint", "image" or "video": which worker, and which settings, a model uses."""
    return "checkpoint" if model_id in CHECKPOINTS else HUB_MODELS[model_id].kind


def worker_name(model_id: str) -> str:
    """The name of the worker class that runs a model."""
    kind = worker_kind(model_id)
    if kind == "checkpoint":
        return "Generator"
    if kind == "video":
        return "VideoGenerator"
    return "LargeImageGenerator" if HUB_MODELS[model_id].large else "ImageGenerator"


@app.function(
    image=web_image,
    secrets=[modal.Secret.from_name("gpu-image-app-key")],
    volumes={MODELS_DIR: models_volume},
)
@modal.asgi_app(label="gpu-image-api")
def api():
    from fastapi import Depends, FastAPI, Header, HTTPException
    from fastapi.middleware.cors import CORSMiddleware
    from pydantic import BaseModel, Field

    web = FastAPI(title="GPU Image")
    web.add_middleware(
        CORSMiddleware,
        allow_origins=ALLOWED_ORIGINS,
        allow_methods=["GET", "POST"],
        allow_headers=["Authorization", "Content-Type"],
    )

    def check_key(authorization: str = Header(default="")):
        """Only callers with the app key may start (and pay for) GPU jobs."""
        expected = f"Bearer {os.environ['APP_KEY']}"
        if not secrets.compare_digest(authorization.encode(), expected.encode()):
            raise HTTPException(status_code=401, detail="Wrong or missing app key.")

    class LoraChoice(BaseModel):
        version_id: int = Field(ge=1, le=10**10)          # Civitai model version id
        strength: float = Field(default=1.0, ge=-2, le=3)

    CharacterPrompt = Annotated[str, Field(min_length=1, max_length=4000)]

    class GenerateRequest(BaseModel):
        prompt: str = Field(min_length=1, max_length=4000)
        negative_prompt: str = Field(default="", max_length=4000)  # checkpoints only
        model: str = DEFAULT_MODEL
        width: int = Field(default=1024, ge=256, le=2752)
        height: int = Field(default=1024, ge=256, le=2752)
        steps: int = Field(default=28, ge=1, le=60)
        guidance: float = Field(default=5.5, ge=0, le=20)  # checkpoints only
        seed: int = Field(default=0, ge=0, le=2**32 - 1)
        loras: list[LoraChoice] = Field(default_factory=list, max_length=MAX_LORAS)  # models that take LoRAs
        # Two characters in one picture (checkpoints only): the prompts of the left and the right
        # one, or if `stacked`, of the upper and the lower one (riding piggyback, say). `prompt`
        # then holds what both share: the scene and the style.
        characters: list[CharacterPrompt] | None = Field(default=None, min_length=2, max_length=2)
        stacked: bool = False

    def is_downloaded(model_id: str) -> bool:
        """Whether the model is in the volume. Re-reads the volume only when it seems missing."""
        if is_installed(model_id):
            return True
        models_volume.reload()  # it may have been downloaded since this container started
        return is_installed(model_id)

    def check_size(model_id: str, width: int, height: int):
        largest, pixels, multiple = SIZE_LIMITS[worker_kind(model_id)]
        if max(width, height) > largest or width * height > pixels or width % multiple or height % multiple:
            raise HTTPException(
                status_code=400,
                detail=f"{width}x{height} doesn't suit '{model_id}': sides up to {largest} px, "
                       f"multiples of {multiple}. Update the app (reopen it) and try again.",
            )

    @web.get("/models", dependencies=[Depends(check_key)])
    def list_models():
        known = [*CHECKPOINTS, *HUB_MODELS]
        return {"models": [m for m in known if is_downloaded(m)], "default": DEFAULT_MODEL}

    @web.post("/generate", dependencies=[Depends(check_key)])
    def generate(request: GenerateRequest):
        model_id = request.model
        if model_id not in CHECKPOINTS and model_id not in HUB_MODELS:
            raise HTTPException(status_code=400, detail=f"Unknown model '{model_id}'. Run the deploy workflow to update the service.")
        # Without this check a GPU would start, fail to find the files, and keep being retried.
        if not is_downloaded(model_id):
            raise HTTPException(
                status_code=400,
                detail=f"The model '{model_id}' isn't downloaded on your Modal service yet. "
                       "Run the \"Deploy GPU service to Modal\" workflow with that model (or \"all\") in its models box.",
            )
        check_size(model_id, request.width, request.height)

        kind = worker_kind(model_id)
        if request.loras and not lora_family_for(model_id):
            raise HTTPException(status_code=400, detail=f"'{model_id}' doesn't take LoRAs.")
        if request.characters and kind != "checkpoint":
            raise HTTPException(status_code=400, detail=f"'{model_id}' takes both characters in the prompt itself.")
        # The same LoRA twice would be loaded once anyway: keep the first.
        loras = list({lora.version_id: lora.model_dump() for lora in reversed(request.loras)}.values())[::-1]

        common = {"prompt": request.prompt, "width": request.width, "height": request.height, "seed": request.seed}
        if kind == "checkpoint":
            call = Generator(model_id=model_id).generate.spawn(
                negative_prompt=request.negative_prompt, steps=request.steps, guidance=request.guidance,
                loras=loras, characters=request.characters,
                pair_settings={"stacked": request.stacked}, **common)
        elif kind == "image":
            worker = LargeImageGenerator if HUB_MODELS[model_id].large else ImageGenerator
            call = worker(model_id=model_id).generate.spawn(steps=request.steps, loras=loras, **common)
        else:
            call = VideoGenerator(model_id=model_id).generate.spawn(**common)
        return {"call_id": call.object_id}

    @web.get("/result/{call_id}", dependencies=[Depends(check_key)])
    def result(call_id: str):
        try:
            call = modal.FunctionCall.from_id(call_id)
            output = call.get(timeout=0)
        except (TimeoutError, modal.exception.TimeoutError):
            # Not finished. If the worker has started, it has written its progress.
            state = progress.get(call_id) or {"stage": "starting"}
            return {"status": "pending", **state}
        except modal.exception.OutputExpiredError:
            raise HTTPException(status_code=410, detail="This result has expired.")
        except Exception as error:  # the job itself failed, e.g. a missing model or out of memory
            # Reported as a normal answer, not HTTP 500: the app treats 5xx as a passing
            # server problem and keeps retrying, but a failed job will never succeed.
            return {"status": "failed", "error": str(error) or type(error).__name__}
        return {"status": "done", **output}

    @web.post("/cancel/{call_id}", dependencies=[Depends(check_key)])
    def cancel(call_id: str):
        modal.FunctionCall.from_id(call_id).cancel()
        progress.pop(call_id, None)
        return {"cancelled": True}

    return web


# --------------------------------------------------------------------------------------------
# Smoke test: one image or video per model, to check a deploy works (run by a workflow)
# --------------------------------------------------------------------------------------------

# A fixed, harmless prompt; the user's prompts are never used here.
def thumbnail_base64(image_base64: str, longest_side: int = 384) -> str:
    """A small JPEG of a base64 image, base64-encoded, for printing to a test log."""
    from PIL import Image  # only on the machine running the test
    image = Image.open(io.BytesIO(base64.b64decode(image_base64))).convert("RGB")
    image.thumbnail((longest_side, longest_side))
    buffer = io.BytesIO()
    image.save(buffer, format="JPEG", quality=80)
    return base64.b64encode(buffer.getvalue()).decode()


SMOKE_PROMPT = "A red fox sitting in a snowy forest at sunrise, soft golden light, highly detailed"
SMOKE_SIZES = {"checkpoint": (1024, 1024), "image": (2048, 2048), "video": (960, 544)}
SMOKE_SEED = 1234


@app.local_entrypoint()
def smoke_test(models: str = "normal,video", out_dir: str = "smoke-test", loras: str = "",
               prompt: str = "", negative: str = "", guidance: float = 5.5, size: str = "",
               thumbnails: bool = False, seeds: int = 1, pair_settings: str = ""):
    """
    Makes one test output per model on the deployed service and saves it to `out_dir`, printing
    how long each took (the first call after a deploy includes loading the model).
    `loras` adds LoRAs: Civitai version ids with optional strengths, e.g. "123456:0.8,789012".
    Each model gets the ones made for its family (see LORA_FAMILIES), looked up on Civitai.
    `prompt` replaces the fixed test prompt, and `size` ("1024x1024") the usual test size of
    images. `negative` and `guidance` are for the SDXL checkpoints, the only models with those.
    `thumbnails` prints a small JPEG of each image to the log (as "THUMB <name> <base64>"),
    for checking results where the attached files can't be opened; it needs Pillow.
    To compare wordings, put "||" between several prompts, and make each with several `seeds`:
    the outputs are then named "<model>.p<prompt number>.s<seed number>".
    For two characters (checkpoints only), write "shared ## left ## right" as the prompt;
    `pair_settings` tries other settings than the service's own, e.g. "stacked=1,border=0.5", and
    "show=1" adds a map of who owns what (see two_characters.py).
    """
    prompts = [text.strip() for text in prompt.split("||") if text.strip()] or [SMOKE_PROMPT]
    variants = [(p, s) for p in range(len(prompts)) for s in range(max(1, seeds))]
    loras_by_family: dict[str, list[dict]] = {}
    for item in filter(None, (part.strip() for part in loras.split(","))):
        version_id, _, strength = item.partition(":")
        info = civitai_version_info(int(version_id))
        family = lora_family_of(str(info.get("air", "")), str(info.get("baseModel", "")))
        print(f"LoRA {version_id}: {info.get('baseModel')} -> {family or 'no model here takes it'}")
        loras_by_family.setdefault(family, []).append(
            {"version_id": int(version_id), "strength": float(strength or 1.0)})
    pair_options = {name.strip(): float(value) for name, value in
                    (item.split("=") for item in pair_settings.split(",") if item.strip())}
    Path(out_dir).mkdir(exist_ok=True)
    failures = 0
    for model_id in resolve_models(models):
        kind = worker_kind(model_id)
        width, height = SMOKE_SIZES[kind]
        if size and kind != "video":
            width, height = (int(side) for side in size.lower().split("x"))
        model_loras = loras_by_family.get(lora_family_for(model_id), []) if kind != "video" else []
        # What each kind of worker needs besides the prompt, size and seed.
        extra = {
            "checkpoint": {"negative_prompt": negative, "steps": 28, "guidance": guidance, "loras": model_loras},
            "image": {"steps": 40, "loras": model_loras},
            "video": {},
        }[kind]
        worker = modal.Cls.from_name(APP_NAME, worker_name(model_id))(model_id=model_id)
        for prompt_index, seed_index in variants:
            name = model_id if len(variants) == 1 else f"{model_id}.p{prompt_index + 1}.s{seed_index + 1}"
            shared, *characters = (part.strip() for part in prompts[prompt_index].split("##"))
            if characters:
                extra |= {"characters": characters, "pair_settings": pair_options}
            else:
                extra = {key: value for key, value in extra.items() if key not in ("characters", "pair_settings")}
            started = time.monotonic()
            try:
                output = worker.generate.remote(
                    prompt=shared, width=width, height=height, seed=SMOKE_SEED + seed_index, **extra)
            except Exception as error:
                failures += 1
                print(f"{name}: FAILED after {time.monotonic() - started:.0f} s: {type(error).__name__}: {error}")
                continue
            seconds = time.monotonic() - started
            for key, extension in (("image", "jpg"), ("video", "mp4"), ("poster", "poster.jpg")):
                if key in output:
                    Path(out_dir, f"{name}.{extension}").write_bytes(base64.b64decode(output[key]))
            size_mb = len(output.get("video") or output.get("image") or "") * 3 / 4 / 1e6
            with_loras = f", {len(model_loras)} LoRA(s)" if model_loras else ""
            print(f"{name}: OK in {seconds:.0f} s ({size_mb:.1f} MB{with_loras})")
            if thumbnails and (output.get("image") or output.get("poster")):
                print(f"THUMB {name} {thumbnail_base64(output.get('image') or output['poster'])}")
    if failures:
        raise SystemExit(f"{failures} test(s) failed.")
