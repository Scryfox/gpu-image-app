"""
Two separate characters in one picture, for Stable Diffusion XL checkpoints.

From one prompt that describes two characters, these models blend them: the fox gets the wolf's
fur, both wear the same jacket, or a third character appears. Here each side of the picture
reads its own prompt instead (known as regional prompting, or "attention couple"):

  - The image model looks at the prompt through its cross-attention layers. While a picture with
    two characters is made, those layers run three times: with the shared prompt (scene, style),
    with the left character's prompt and with the right character's.
  - Each spot of the picture takes SHARED_WEIGHT of the shared result, and the rest from the
    character it belongs to. At first that is the one whose part of the picture it is in: the
    first character's is the left half, or the top for poses with one above the other
    (`stacked`: riding piggyback, pinned to the ground). A narrow strip fades between the two.
  - Then the border follows the bodies (see OwnerMap), so that a leg or an arm reaching over it
    stays with its owner. Without this, a kick across the middle was given to the wrong
    character, and someone being carried got the other one's legs.
  - Everything else in the model still sees the whole picture, so the light, the background and
    the way the two touch stay in one piece.

The negative prompt is the same everywhere.

Tried and left out: hiding the two from each other in self-attention (broke the bodies up), and
pushing each away from the other's prompt (changed faces and fur colors).

Use:
    with two_characters(pipe, first_embeds, second_embeds, width, height, stacked=False):
        pipe(**shared_embeds, width=width, height=height, ...)
"""

from contextlib import contextmanager

import torch
import torch.nn.functional as F
from diffusers.models.attention_processor import AttnProcessor2_0

# How much every spot listens to the shared prompt rather than to its own character's.
SHARED_WEIGHT = 0.2
# Where the two parts meet at first (0.5 = the middle). With one above the other it's higher, as
# the lower one's head is often in the top half too: in piggyback pictures split in the middle,
# both became the one on top. Too high, at 0.33, and the upper one often got the other's jacket.
BORDER_SIDE_BY_SIDE = 0.5
BORDER_STACKED = 0.37
# Width of the strip where the two parts fade into each other (1 = whole picture).
FADE_WIDTH = 0.1
# How firmly the border follows the bodies: 0 keeps the picture split down the middle, higher
# values decide sooner for one character or the other.
FOLLOW = 4.0
# Rounds of evening out the shares within each body. Few leave a body with two owners; at 30 the
# whole picture evens out, and the border hardly moves.
BODY_ROUNDS = 8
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


def second_share(rows: int, columns: int, stacked: bool = False, border: float = 0.5,
                 fade_width: float = FADE_WIDTH) -> torch.Tensor:
    """
    For each spot, row by row: 0 in the first character's part of the picture, 1 in the second's,
    fading around `border`. The first is on the left, or on top if `stacked`.
    """
    length = rows if stacked else columns
    centres = (torch.arange(length) + 0.5) / length
    share = ((centres - border) / fade_width + 0.5).clamp(0, 1)
    return share.repeat_interleave(columns) if stacked else share.repeat(rows)


class OwnerMap:
    """
    Which character each spot of the picture belongs to, as the second character's share (0 to 1).

    It starts as the two parts of second_share(). In self-attention, each spot looks at the spots
    it has most to do with, which for a leg is mostly the rest of the same body. So after every
    step, each spot takes over the average share of the spots it looks at most, a few rounds in a
    row. The shares then even out within a body, but hardly between two bodies, and each body goes
    to the character in whose part most of it is.
    """

    def __init__(self, width: int, height: int, stacked: bool, border: float, fade_width: float,
                 follow: float, body_rounds: int):
        self.width = width
        self.height = height
        self.stacked = stacked
        self.border = border
        self.fade_width = fade_width
        self.follow = follow
        self.body_rounds = body_rounds
        self._starts: dict[int, torch.Tensor] = {}  # second_share() per grid size
        self._looks: torch.Tensor | None = None     # this step: who looks at whom, summed over the layers
        self._owners: torch.Tensor | None = None    # [1, 1, rows, columns], from the second step on

    def start(self, tokens: int, like: torch.Tensor) -> torch.Tensor:
        """The shares at the start, for a layer that sees the picture as `tokens` spots."""
        if tokens not in self._starts:
            grid = grid_of(tokens, self.width, self.height)
            share = second_share(*grid, self.stacked, self.border, self.fade_width)
            self._starts[tokens] = share.to(like.device, torch.float32)
        return self._starts[tokens]

    def share(self, tokens: int, like: torch.Tensor) -> torch.Tensor:
        """The second character's share of each spot of this grid, as [1, tokens, 1]."""
        if self._owners is None:
            share = self.start(tokens, like)
        else:
            grid = grid_of(tokens, self.width, self.height)
            share = F.interpolate(self._owners, size=grid, mode="bilinear", align_corners=False).flatten()
        return share[None, :, None].to(like.dtype)

    def watch(self, attn, picture: torch.Tensor):
        """Notes who looks at whom in one self-attention layer; `picture` is its input, [1, tokens, channels]."""
        query, key = (
            layer(picture).view(1, picture.shape[1], attn.heads, -1).transpose(1, 2).float()
            for layer in (attn.to_q, attn.to_k)
        )
        looks = (query @ key.transpose(-1, -2) / query.shape[-1] ** 0.5).softmax(dim=-1).mean(dim=1)[0]
        self._looks = looks if self._looks is None else self._looks + looks

    def next_step(self):
        """Moves the border, from the step just made. Called before each run of the image model."""
        if self._looks is None:
            return
        owners = self._owners_of_bodies(self._looks)
        self._looks = None
        previous = self._owners
        if previous is None:
            previous = self.start(owners.numel(), owners)
        owners = previous.flatten() * MEMORY + owners * (1 - MEMORY)
        self._owners = owners.view(1, 1, *grid_of(owners.numel(), self.width, self.height))

    def _owners_of_bodies(self, looks: torch.Tensor) -> torch.Tensor:
        """The new shares, from how much each spot looks at each other spot ([tokens, tokens])."""
        tokens = looks.shape[0]
        # Each spot's strongest links, counted both ways, and not to itself.
        looks = (looks + looks.T).fill_diagonal_(0)
        strongest = looks.topk(max(8, tokens // 40), dim=-1)
        links = torch.zeros_like(looks).scatter_(1, strongest.indices, strongest.values)
        links = links / links.sum(dim=-1, keepdim=True).clamp_min(1e-9)

        start = self.start(tokens, links)
        share = start
        for _ in range(self.body_rounds):
            share = 0.95 * (links @ share) + 0.05 * start  # a little of the start keeps the sides apart
        # Evening out also pulls all shares together: spread them again, around the middle.
        low, high = share.quantile(0.1), share.quantile(0.9)
        middle, spread = (low + high) / 2, (high - low).clamp_min(1e-3)
        return ((share - middle) / spread * self.follow / 2 + 0.5).clamp(0, 1)

    def shown_beside(self, image):
        """For tests: the image, and next to it who owns what (light = the second character)."""
        from PIL import Image

        grid = grid_of(self._owners.numel(), self.width, self.height)
        levels = (self._owners.view(grid).float().cpu() * 255).byte().numpy()
        owners = Image.fromarray(levels).convert("RGB").resize(image.size)
        both = Image.new("RGB", (image.width * 2, image.height))
        both.paste(image, (0, 0))
        both.paste(Image.blend(image, owners, 0.7), (image.width, 0))
        return both


class CharacterAttention:
    """Cross-attention that gives each spot of the picture its own character's prompt."""

    def __init__(self, first_embeds, second_embeds, owners: OwnerMap, shared_weight: float):
        self.first_embeds = first_embeds
        self.second_embeds = second_embeds
        self.owners = owners
        self.shared_weight = shared_weight
        self.attend = AttnProcessor2_0()  # ordinary cross-attention

    def __call__(self, attn, hidden_states, encoder_hidden_states=None, attention_mask=None, temb=None, **kwargs):
        shared = self.attend(attn, hidden_states, encoder_hidden_states, attention_mask, temb)
        # The batch is [negative, positive], or only [positive] without guidance: the character
        # prompts apply to the last one.
        picture = hidden_states[-1:]
        first = self.attend(attn, picture, self.first_embeds.to(picture))
        second = self.attend(attn, picture, self.second_embeds.to(picture))
        share = self.owners.share(picture.shape[1], first)
        characters = first * (1 - share) + second * share
        positive = shared[-1:] * self.shared_weight + characters * (1 - self.shared_weight)
        return torch.cat([shared[:-1], positive])


class WatchedSelfAttention:
    """Ordinary self-attention that also shows an OwnerMap which spots belong together."""

    def __init__(self, owners: OwnerMap):
        self.owners = owners
        self.attend = AttnProcessor2_0()

    def __call__(self, attn, hidden_states, encoder_hidden_states=None, attention_mask=None, temb=None, **kwargs):
        self.owners.watch(attn, hidden_states[-1:])
        return self.attend(attn, hidden_states, encoder_hidden_states, attention_mask, temb)


@contextmanager
def two_characters(pipe, first_embeds, second_embeds, width: int, height: int, stacked: bool = False,
                   border: float | None = None, shared_weight: float = SHARED_WEIGHT,
                   fade_width: float = FADE_WIDTH, follow: float = FOLLOW, body_rounds: int = BODY_ROUNDS):
    """
    While this is active, `pipe` draws two separate characters: the first on the left and the
    second on the right, or the first above the second if `stacked`. Always switched off after.
    Gives the OwnerMap. The other settings are the constants at the top; `follow=0` keeps the
    border where it starts.
    """
    if border is None:
        border = BORDER_STACKED if stacked else BORDER_SIDE_BY_SIDE
    owners = OwnerMap(width, height, bool(stacked), border, fade_width, follow, int(body_rounds))
    for_characters = CharacterAttention(first_embeds, second_embeds, owners, shared_weight)
    watched = WatchedSelfAttention(owners)

    def processor_for(name: str, processor):
        # "attn2" layers look at the prompt; "attn1" layers are the picture looking at itself.
        if name.endswith("attn2.processor"):
            return for_characters
        if follow and name.startswith(BODY_LAYERS):
            return watched
        return processor

    original = dict(pipe.unet.attn_processors)
    pipe.unet.set_attn_processor({name: processor_for(name, each) for name, each in original.items()})
    step_hook = pipe.unet.register_forward_pre_hook(lambda *_: owners.next_step())
    try:
        yield owners
    finally:
        step_hook.remove()
        pipe.unet.set_attn_processor(original)
