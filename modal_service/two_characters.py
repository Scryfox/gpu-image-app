"""
Two separate characters in one picture, for Stable Diffusion XL checkpoints.

From one prompt that describes two characters, these models blend them: the fox gets the wolf's
fur, both wear the same jacket, or the same animal appears twice. Here each half of the picture
reads its own prompt instead (known as regional prompting, or "attention couple"):

  - The image model looks at the prompt through its cross-attention layers. While a picture with
    two characters is made, those layers run three times: with the shared prompt (scene, style),
    with the left character's prompt and with the right character's.
  - Each spot of the picture then takes SHARED_WEIGHT of the shared result, and the rest from the
    character whose side it is on. In a narrow strip in the middle, the two fade into each other.
  - Everything else in the model still sees the whole picture, so the light, the background and
    the way the two stand together stay in one piece.

The negative prompt is the same everywhere.

Use:
    with two_characters(pipe, left_embeds, right_embeds, width, height):
        pipe(**shared_embeds, width=width, height=height, ...)
"""

from contextlib import contextmanager

import torch
from diffusers.models.attention_processor import AttnProcessor2_0

# How much every spot listens to the shared prompt rather than to its own character's.
SHARED_WEIGHT = 0.2
# Width of the strip in the middle where the two sides fade into each other (1 = whole picture).
FADE_WIDTH = 0.1

# SDXL's cross-attention works on grids of the picture's latents (1/8 size) halved once or twice.
LATENT_SCALE = 8
HALVINGS = 4  # look a little further than needed, in case a checkpoint differs


def grid_of(tokens: int, width: int, height: int) -> tuple[int, int]:
    """The (rows, columns) of a layer that sees the picture as `tokens` spots."""
    rows, columns = height // LATENT_SCALE, width // LATENT_SCALE
    for _ in range(HALVINGS):
        if rows * columns == tokens:
            return rows, columns
        rows, columns = (rows + 1) // 2, (columns + 1) // 2  # the model rounds up when it halves
    raise ValueError(f"No grid of {tokens} spots in a {width}x{height} picture.")


def right_side_share(rows: int, columns: int) -> torch.Tensor:
    """For each spot, row by row: 0 on the left, 1 on the right, fading in the middle strip."""
    centres = (torch.arange(columns) + 0.5) / columns
    across = ((centres - 0.5) / FADE_WIDTH + 0.5).clamp(0, 1)
    return across.repeat(rows)


class TwoCharacterAttention:
    """
    Cross-attention that gives each half of the picture its own character's prompt.
    One of these serves all cross-attention layers while one picture is made.
    """

    def __init__(self, left_embeds, right_embeds, width: int, height: int, shared_weight: float):
        self.left_embeds = left_embeds
        self.right_embeds = right_embeds
        self.width = width
        self.height = height
        self.shared_weight = shared_weight
        self.attend = AttnProcessor2_0()  # ordinary cross-attention
        self._shares: dict[int, torch.Tensor] = {}  # right_side_share() per grid size

    def _right_share(self, like: torch.Tensor) -> torch.Tensor:
        tokens = like.shape[1]
        if tokens not in self._shares:
            share = right_side_share(*grid_of(tokens, self.width, self.height))
            self._shares[tokens] = share[None, :, None].to(like.device, like.dtype)
        return self._shares[tokens]

    def __call__(self, attn, hidden_states, encoder_hidden_states=None, attention_mask=None, temb=None, **kwargs):
        shared = self.attend(attn, hidden_states, encoder_hidden_states, attention_mask, temb)
        # The batch is [negative, positive], or only [positive] without guidance: the character
        # prompts apply to the last one.
        picture = hidden_states[-1:]
        left = self.attend(attn, picture, self.left_embeds.to(picture))
        right = self.attend(attn, picture, self.right_embeds.to(picture))
        right_share = self._right_share(left)
        characters = left * (1 - right_share) + right * right_share
        positive = shared[-1:] * self.shared_weight + characters * (1 - self.shared_weight)
        return torch.cat([shared[:-1], positive])


@contextmanager
def two_characters(pipe, left_embeds, right_embeds, width: int, height: int,
                   shared_weight: float = SHARED_WEIGHT):
    """While this is active, `pipe` draws one character on each half. Always switched off after."""
    original = dict(pipe.unet.attn_processors)
    ours = TwoCharacterAttention(left_embeds, right_embeds, width, height, shared_weight)
    # Cross-attention layers are the ones named "attn2"; "attn1" is the picture looking at itself.
    pipe.unet.set_attn_processor({
        name: ours if name.endswith("attn2.processor") else processor
        for name, processor in original.items()
    })
    try:
        yield
    finally:
        pipe.unet.set_attn_processor(original)
