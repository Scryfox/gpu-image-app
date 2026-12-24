"""
Two separate characters in one picture, for Stable Diffusion XL checkpoints.

From one prompt that describes two characters, these models blend them: the fox gets the wolf's
fur, both wear the same jacket, or a third character appears. Here each side of the picture
reads its own prompt instead (known as regional prompting, or "attention couple"):

  - The image model looks at the prompt through its cross-attention layers. While a picture with
    two characters is made, those layers run three times: with the shared prompt (scene, style),
    with the left character's prompt and with the right character's.
  - Each spot of the picture takes SHARED_WEIGHT of the shared result, and the rest from the
    character it belongs to. At first that is the one whose half it is in, with a narrow strip in
    the middle where the two fade into each other.
  - Then the border follows the bodies (see OwnerMap), so that a leg or an arm reaching over the
    middle stays with its owner. Without this, a kick across the middle was given to the wrong
    character, and someone being carried got the other one's legs.
  - Everything else in the model still sees the whole picture, so the light, the background and
    the way the two touch stay in one piece.

The negative prompt is the same everywhere.

Use:
    with two_characters(pipe, left_embeds, right_embeds, width, height):
        pipe(**shared_embeds, width=width, height=height, ...)
"""

from contextlib import contextmanager

import torch
import torch.nn.functional as F
from diffusers.models.attention_processor import AttnProcessor2_0

# How much every spot listens to the shared prompt rather than to its own character's.
SHARED_WEIGHT = 0.2
# Width of the strip in the middle where the two sides fade into each other (1 = whole picture).
FADE_WIDTH = 0.1
# How firmly the border follows the bodies: 0 keeps the picture split down the middle, higher
# values decide sooner for one character or the other.
FOLLOW = 4.0
# How much of the previous steps' border is kept at each step, so that it doesn't flicker.
MEMORY = 0.5

# SDXL's attention works on grids of the picture's latents (1/8 size) halved once or twice.
LATENT_SCALE = 8
HALVINGS = 4  # look a little further than needed, in case a checkpoint differs
# The layers whose self-attention shows best which spots belong together: the coarse grid, on the
# way back up, where the model deals in whole bodies rather than textures.
BODY_LAYERS = "up_blocks.0."


def grid_of(tokens: int, width: int, height: int) -> tuple[int, int]:
    """The (rows, columns) of a layer that sees the picture as `tokens` spots."""
    rows, columns = height // LATENT_SCALE, width // LATENT_SCALE
    for _ in range(HALVINGS):
        if rows * columns == tokens:
            return rows, columns
        rows, columns = (rows + 1) // 2, (columns + 1) // 2  # the model rounds up when it halves
    raise ValueError(f"No grid of {tokens} spots in a {width}x{height} picture.")


def right_side_share(rows: int, columns: int, fade_width: float = FADE_WIDTH) -> torch.Tensor:
    """For each spot, row by row: 0 on the left, 1 on the right, fading in the middle strip."""
    centres = (torch.arange(columns) + 0.5) / columns
    across = ((centres - 0.5) / fade_width + 0.5).clamp(0, 1)
    return across.repeat(rows)


class OwnerMap:
    """
    Which character each spot of the picture belongs to, as the right character's share (0 to 1).

    It starts as the two halves. In self-attention, each spot looks at the spots it has most to
    do with, which for a leg is mostly the rest of the same body. So at every step this asks, for
    each spot: of what it looks at, how much is in the right half? A leg that reaches into the
    right half from a body on the left looks mostly left, and goes to the left character.
    """

    def __init__(self, width: int, height: int, fade_width: float, follow: float):
        self.width = width
        self.height = height
        self.fade_width = fade_width
        self.follow = follow
        self._halves: dict[int, torch.Tensor] = {}  # right_side_share() per grid size
        self._votes: list[torch.Tensor] = []        # this step's answers, one per layer
        self._owners: torch.Tensor | None = None    # [1, 1, rows, columns], once there are votes

    def halves(self, tokens: int, like: torch.Tensor) -> torch.Tensor:
        if tokens not in self._halves:
            grid = grid_of(tokens, self.width, self.height)
            self._halves[tokens] = right_side_share(*grid, self.fade_width).to(like.device, torch.float32)
        return self._halves[tokens]

    def share(self, tokens: int, like: torch.Tensor) -> torch.Tensor:
        """The right character's share of each spot of this grid, as [1, tokens, 1]."""
        if self._owners is None:
            share = self.halves(tokens, like)
        else:
            grid = grid_of(tokens, self.width, self.height)
            share = F.interpolate(self._owners, size=grid, mode="bilinear", align_corners=False).flatten()
        return share[None, :, None].to(like.dtype)

    def vote(self, attn, picture: torch.Tensor):
        """Asks one self-attention layer; `picture` is what it is given, [1, tokens, channels]."""
        tokens = picture.shape[1]
        query, key = (
            layer(picture).view(1, tokens, attn.heads, -1).transpose(1, 2).float()
            for layer in (attn.to_q, attn.to_k)
        )
        halves = self.halves(tokens, picture)[None, None, :, None].expand(1, attn.heads, tokens, 1)
        looks_right = F.scaled_dot_product_attention(query, key, halves)  # [1, heads, tokens, 1]
        self._votes.append(looks_right.mean(dim=1).flatten())

    def next_step(self):
        """Counts the votes of the step just made. Called before each run of the image model."""
        if not self._votes:
            return
        looks_right = torch.stack(self._votes).mean(dim=0)
        self._votes = []
        owners = ((looks_right - 0.5) * self.follow + 0.5).clamp(0, 1)
        owners = owners.view(1, 1, *grid_of(owners.numel(), self.width, self.height))
        previous = self._owners
        if previous is None:
            previous = self.halves(owners.numel(), owners).view_as(owners)
        self._owners = previous * MEMORY + owners * (1 - MEMORY)


class CharacterAttention:
    """Cross-attention that gives each spot of the picture its own character's prompt."""

    def __init__(self, left_embeds, right_embeds, owners: OwnerMap, shared_weight: float):
        self.left_embeds = left_embeds
        self.right_embeds = right_embeds
        self.owners = owners
        self.shared_weight = shared_weight
        self.attend = AttnProcessor2_0()  # ordinary cross-attention

    def __call__(self, attn, hidden_states, encoder_hidden_states=None, attention_mask=None, temb=None, **kwargs):
        shared = self.attend(attn, hidden_states, encoder_hidden_states, attention_mask, temb)
        # The batch is [negative, positive], or only [positive] without guidance: the character
        # prompts apply to the last one.
        picture = hidden_states[-1:]
        left = self.attend(attn, picture, self.left_embeds.to(picture))
        right = self.attend(attn, picture, self.right_embeds.to(picture))
        right_share = self.owners.share(picture.shape[1], left)
        characters = left * (1 - right_share) + right * right_share
        positive = shared[-1:] * self.shared_weight + characters * (1 - self.shared_weight)
        return torch.cat([shared[:-1], positive])


class VotingSelfAttention:
    """Ordinary self-attention that also tells an OwnerMap which spots belong together."""

    def __init__(self, owners: OwnerMap):
        self.owners = owners
        self.attend = AttnProcessor2_0()

    def __call__(self, attn, hidden_states, encoder_hidden_states=None, attention_mask=None, temb=None, **kwargs):
        self.owners.vote(attn, hidden_states[-1:])
        return self.attend(attn, hidden_states, encoder_hidden_states, attention_mask, temb)


@contextmanager
def two_characters(pipe, left_embeds, right_embeds, width: int, height: int,
                   shared_weight: float = SHARED_WEIGHT, fade_width: float = FADE_WIDTH, follow: float = FOLLOW):
    """While this is active, `pipe` draws two separate characters. Always switched off after."""
    owners = OwnerMap(width, height, fade_width, follow)
    for_characters = CharacterAttention(left_embeds, right_embeds, owners, shared_weight)
    voting = VotingSelfAttention(owners)

    def processor_for(name: str, processor):
        # "attn2" layers look at the prompt; "attn1" layers are the picture looking at itself.
        if name.endswith("attn2.processor"):
            return for_characters
        if follow and name.startswith(BODY_LAYERS):
            return voting
        return processor

    original = dict(pipe.unet.attn_processors)
    pipe.unet.set_attn_processor({name: processor_for(name, each) for name, each in original.items()})
    step_hook = pipe.unet.register_forward_pre_hook(lambda *_: owners.next_step())
    try:
        yield owners
    finally:
        step_hook.remove()
        pipe.unet.set_attn_processor(original)
