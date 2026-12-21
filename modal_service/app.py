"""
GPU Image: Modal service that runs Stable Diffusion XL checkpoints (such as Lox's Furry Land)
on a GPU that starts when an image is requested and shuts down shortly after.

Pieces:
  download_models  one-off job that copies model files from Civitai into a Modal Volume
  Generator        the GPU worker: loads a checkpoint and makes one image per call
  api              a small web API the phone app calls (start a job, check it, cancel it)

The web API is asynchronous so the phone can close the app mid-job and pick the result up later:
  POST /generate          -> {"call_id": "..."}            starts a job, returns at once
  GET  /result/{call_id}  -> {"status": "pending", ...}     while waiting
                          -> {"status": "done", "image": "<base64 JPEG>", "seed": 123}
  POST /cancel/{call_id}  -> {"cancelled": true}
  GET  /models            -> {"models": [...]}             which models are installed

Every request needs the header "Authorization: Bearer <APP_KEY>", where APP_KEY is stored in the
Modal secret "gpu-image-app-key". Deploy with the GitHub Actions workflow in
.github/workflows/deploy-modal.yml (see modal_service/README.md).
"""

import base64
import io
import os
import secrets
import urllib.request
from pathlib import Path

import modal

# --------------------------------------------------------------------------------------------
# Settings
# --------------------------------------------------------------------------------------------

APP_NAME = "gpu-image"

# Models this service knows, by the ids the phone app uses. Values are Civitai model *version* ids.
CHECKPOINTS = {
    "lox-furry-land-v5": 2820070,    # https://civitai.com/models/1977081 by DrLox
    "nova-furry-xl-v18": 2943166,    # https://civitai.com/models/503815 by Crody
    "indigo-furry-mix-xl": 2766259,  # https://civitai.com/models/579632 by indigowing
    "nova-kemono-xl-v8": 2765021,    # https://civitai.com/models/1641408 by Crody
    "nova-animal-xl-v12": 2814977,   # https://civitai.com/models/784543 by Crody
    "furrytoonmix-xl-v3b": 3209518,  # https://civitai.com/models/97479 by Epitaph
}
DEFAULT_MODEL = "lox-furry-land-v5"

# GPU choice, in order of preference. Modal uses the first type with a free machine, so a
# busy GPU type doesn't leave images stuck in a queue. All of these run SDXL comfortably:
#   L4    cheapest per second; a 1024x1024, 28-step image in roughly 10-15 s
#   A10G  a little more per second, a little faster
#   L40S  about twice the L4's price per second, roughly twice as fast
GPU = ["L4", "A10G", "L40S"]
# How long a GPU stays on after the last image, in case another follows. Billed while idle,
# so keep it short for occasional single images.
IDLE_SECONDS = 30

# Web pages allowed to call the API from a browser.
ALLOWED_ORIGINS = [
    "https://scryfox.github.io",
    "http://localhost:8765",  # local testing
]

MODELS_DIR = Path("/models")
models_volume = modal.Volume.from_name("gpu-image-models", create_if_missing=True)
progress = modal.Dict.from_name("gpu-image-progress", create_if_missing=True)

app = modal.App(APP_NAME)

# --------------------------------------------------------------------------------------------
# Container images
# --------------------------------------------------------------------------------------------

gpu_image = (
    modal.Image.debian_slim(python_version="3.12")
    .pip_install(
        "torch==2.15.0",
        "diffusers==0.43.0",
        "transformers==5.26.0",
        "accelerate==1.16.0",
        "safetensors==0.8.0",
        "pillow==13.0.0",
    )
    # Long prompts and (word:1.2) weights; see prompt_encoding.py.
    .add_local_file(Path(__file__).parent / "prompt_encoding.py", "/root/prompt_encoding.py")
)

web_image = modal.Image.debian_slim(python_version="3.12").pip_install("fastapi[standard]==0.165.2")


# --------------------------------------------------------------------------------------------
# One-off: copy model files from Civitai into the volume
# --------------------------------------------------------------------------------------------

@app.function(
    image=modal.Image.debian_slim(python_version="3.12"),
    volumes={MODELS_DIR: models_volume},
    secrets=[modal.Secret.from_name("gpu-image-civitai")],
    timeout=60 * 60,
)
def download_models(models: str = DEFAULT_MODEL):
    """Downloads the comma-separated model ids (or "all") that aren't in the volume yet."""
    wanted = list(CHECKPOINTS) if models.strip() == "all" else [m.strip() for m in models.split(",") if m.strip()]
    token = os.environ["CIVITAI_TOKEN"]

    for model_id in wanted:
        if model_id not in CHECKPOINTS:
            raise ValueError(f"Unknown model '{model_id}'. Known: {', '.join(CHECKPOINTS)}")
        target = MODELS_DIR / f"{model_id}.safetensors"
        if target.exists() and target.stat().st_size > 1_000_000_000:
            print(f"{model_id}: already downloaded")
            continue

        url = f"https://civitai.com/api/download/models/{CHECKPOINTS[model_id]}?token={token}"
        partial = target.with_suffix(".part")
        print(f"{model_id}: downloading...")
        request = urllib.request.Request(url, headers={"User-Agent": "gpu-image-modal"})
        with urllib.request.urlopen(request) as response, open(partial, "wb") as out:
            done = 0
            while chunk := response.read(16 * 1024 * 1024):
                out.write(chunk)
                done += len(chunk)
                if done % (512 * 1024 * 1024) < len(chunk):
                    print(f"  {done / 1e9:.1f} GB")
        partial.rename(target)
        print(f"{model_id}: done ({target.stat().st_size / 1e9:.1f} GB)")

    models_volume.commit()


# --------------------------------------------------------------------------------------------
# The GPU worker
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
)
class Generator:
    model_id: str = modal.parameter(default=DEFAULT_MODEL)

    @modal.enter(snap=True)
    def load_to_memory(self):
        """Runs once, then is captured in the snapshot: read the checkpoint into CPU memory."""
        import torch
        from diffusers import EulerAncestralDiscreteScheduler, StableDiffusionXLPipeline
        from diffusers.utils import logging as diffusers_logging
        from transformers.utils import logging as transformers_logging

        # Libraries' warnings can quote prompt text; keep prompts out of the logs.
        diffusers_logging.set_verbosity_error()
        transformers_logging.set_verbosity_error()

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

    @modal.enter(snap=False)
    def move_to_gpu(self):
        """Runs on every start, after the snapshot is restored."""
        self.pipe.to("cuda")

    @modal.method()
    def generate(self, prompt: str, negative_prompt: str, width: int, height: int,
                 steps: int, guidance: float, seed: int) -> dict:
        import sys

        import torch

        # prompt_encoding.py is added to the container at /root (see gpu_image above).
        if "/root" not in sys.path:
            sys.path.insert(0, "/root")
        from prompt_encoding import encode_prompts

        call_id = modal.current_function_call_id()
        progress.put(call_id, {"stage": "running", "step": 0, "steps": steps})

        def report_step(pipe, step, timestep, kwargs):
            # Report every few steps; each write is a network call.
            if step % 4 == 0:
                progress.put(call_id, {"stage": "running", "step": step, "steps": steps})
            return kwargs

        # The whole prompt, however long, with (word:1.2) weights, read from the text encoders'
        # penultimate layer: the same as Civitai's "clip skip 2" (diffusers' clip_skip must stay
        # unset for that; clip_skip=1 would skip one layer more).
        embeds = encode_prompts(self.pipe, prompt, negative_prompt)

        image = self.pipe(
            **embeds,
            width=width,
            height=height,
            num_inference_steps=steps,
            guidance_scale=guidance,
            generator=torch.Generator("cuda").manual_seed(seed),
            callback_on_step_end=report_step,
        ).images[0]

        buffer = io.BytesIO()
        image.save(buffer, format="JPEG", quality=95)
        progress.pop(call_id, None)
        return {"image": base64.b64encode(buffer.getvalue()).decode("ascii"), "seed": seed}


# --------------------------------------------------------------------------------------------
# The web API the phone calls
# --------------------------------------------------------------------------------------------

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

    class GenerateRequest(BaseModel):
        prompt: str = Field(min_length=1, max_length=4000)
        negative_prompt: str = Field(default="", max_length=4000)
        model: str = DEFAULT_MODEL
        width: int = Field(default=1024, ge=512, le=1536, multiple_of=8)
        height: int = Field(default=1024, ge=512, le=1536, multiple_of=8)
        steps: int = Field(default=28, ge=1, le=60)
        guidance: float = Field(default=5.5, ge=1, le=20)
        seed: int = Field(default=0, ge=0, le=2**32 - 1)

    def is_downloaded(model_id: str) -> bool:
        """Whether the model's file is in the volume. Re-reads the volume only when it seems missing."""
        path = MODELS_DIR / f"{model_id}.safetensors"
        if path.exists():
            return True
        models_volume.reload()  # it may have been downloaded since this container started
        return path.exists()

    @web.get("/models", dependencies=[Depends(check_key)])
    def list_models():
        installed = [m for m in CHECKPOINTS if is_downloaded(m)]
        return {"models": installed, "default": DEFAULT_MODEL}

    @web.post("/generate", dependencies=[Depends(check_key)])
    def generate(request: GenerateRequest):
        if request.model not in CHECKPOINTS:
            raise HTTPException(status_code=400, detail=f"Unknown model '{request.model}'.")
        # Without this check a GPU would start, fail to find the file, and keep being retried.
        if not is_downloaded(request.model):
            raise HTTPException(
                status_code=400,
                detail=f"The model '{request.model}' isn't downloaded on your Modal service yet. "
                       "Run the \"Deploy GPU service to Modal\" workflow with that model (or \"all\") in its models box.",
            )
        call = Generator(model_id=request.model).generate.spawn(
            prompt=request.prompt,
            negative_prompt=request.negative_prompt,
            width=request.width,
            height=request.height,
            steps=request.steps,
            guidance=request.guidance,
            seed=request.seed,
        )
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
