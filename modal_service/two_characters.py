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


def second_share(rows: int, columns: int, fade_width: float = FADE_WIDTH, stacked: bool = False,
                 border: float = 0.5) -> torch.Tensor:
    """
    For each spot, row by row: 0 where the first character starts out, 1 for the second, fading in
    the strip between them, which is centred at `border` (0.5 = the middle of the picture). The
    first is on the left, or on top if `stacked`.
    """
    length = rows if stacked else columns
    centres = (torch.arange(length) + 0.5) / length
    share = ((centres - border) / fade_width + 0.5).clamp(0, 1)
    return share.repeat_interleave(columns) if stacked else share.repeat(rows)


class OwnerMap:
    """
    Which character each spot of the picture belongs to, as the right character's share (0 to 1).

    It starts as the two halves. In self-attention, each spot looks at the spots it has most to
    do with, which for a leg is mostly the rest of the same body. So at every step this asks, for
    each spot: of what it looks at, how much is in the right half? A leg that reaches into the
    right half from a body on the left looks mostly left, and goes to the left character.
    """

    def __init__(self, width: int, height: int, fade_width: float, follow: float,
                 stacked: bool = False, border: float = 0.5, spread: float = 0.0, bodies: int = 0):
        self.width = width
        self.height = height
        self.fade_width = fade_width
        self.follow = follow
        self.stacked = stacked
        self.border = border
        self.spread = spread
        self.bodies = bodies
        self._looks: torch.Tensor | None = None     # this step's sum of who looks at whom (for `bodies`)
        self.step = -1  # counts the runs of the image model, from 0
        self._halves: dict[int, torch.Tensor] = {}  # second_share() per grid size
        self._votes: list[torch.Tensor] = []        # this step's answers, one per layer
        self._owners: torch.Tensor | None = None    # [1, 1, rows, columns], once there are votes

    def halves(self, tokens: int, like: torch.Tensor) -> torch.Tensor:
        if tokens not in self._halves:
            grid = grid_of(tokens, self.width, self.height)
            self._halves[tokens] = second_share(
                *grid, self.fade_width, self.stacked, self.border).to(like.device, torch.float32)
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
        if self.bodies:
            looks = (query @ key.transpose(-1, -2) / query.shape[-1] ** 0.5).softmax(dim=-1).mean(dim=1)[0]
            self._looks = looks if self._looks is None else self._looks + looks
            return
        # With `spread`, partly by the border as it is now instead of by the halves: a body that lies
        # across both halves can then still end up with one owner.
        belongs = self.halves(tokens, picture) * (1 - self.spread)
        belongs = belongs + self.share(tokens, query).flatten() * self.spread
        belongs = belongs[None, None, :, None].expand(1, attn.heads, tokens, 1)
        looks_right = F.scaled_dot_product_attention(query, key, belongs)  # [1, heads, tokens, 1]
        self._votes.append(looks_right.mean(dim=1).flatten())

    def next_step(self):
        """Counts the votes of the step just made. Called before each run of the image model."""
        self.step += 1
        if self._looks is not None:
            owners = self._owners_of_bodies(self._looks)
            self._looks = None
        elif self._votes:
            looks_right = torch.stack(self._votes).mean(dim=0)
            self._votes = []
            owners = ((looks_right - 0.5) * self.follow + 0.5).clamp(0, 1)
        else:
            return
        owners = owners.view(1, 1, *grid_of(owners.numel(), self.width, self.height))
        previous = self._owners
        if previous is None:
            previous = self.halves(owners.numel(), owners).view_as(owners)
        self._owners = previous * MEMORY + owners * (1 - MEMORY)


    def _owners_of_bodies(self, looks: torch.Tensor) -> torch.Tensor:
        """
        One owner per body, from how much each spot looks at each other spot ([tokens, tokens]).

        Every spot repeatedly takes over the average share of the spots it has most to do with,
        so the shares even out within a body, but hardly between two bodies. A body then goes to
        the character in whose part of the picture most of it is.
        """
        tokens = looks.shape[0]
        looks = looks.clone().fill_diagonal_(0)
        looks = (looks + looks.T) / 2
        strongest = looks.topk(max(8, tokens // 40), dim=-1)
        links = torch.zeros_like(looks).scatter_(1, strongest.indices, strongest.values)
        links = links / links.sum(dim=-1, keepdim=True).clamp_min(1e-9)
        start = self.halves(tokens, links)
        share = start
        for _ in range(int(self.bodies)):
            share = 0.95 * (links @ share) + 0.05 * start
        low, high = share.quantile(0.1), share.quantile(0.9)
        middle, width = (low + high) / 2, (high - low).clamp_min(1e-3)
        return ((share - middle) / width * self.follow / 2 + 0.5).clamp(0, 1)

    def picture(self, image):
        """For tests: the image with, below it, who owns what (white = the second character)."""
        from PIL import Image

        owners = self._owners if self._owners is not None else torch.zeros(1, 1, 1, 1)
        levels = (owners[0, 0].float().cpu() * 255).byte().numpy()
        shown = Image.new("RGB", (image.width * 2, image.height))
        shown.paste(image, (0, 0))
        shown.paste(Image.blend(image, Image.fromarray(levels).convert("RGB").resize(image.size), 0.7), (image.width, 0))
        return shown


class CharacterAttention:
    """Cross-attention that gives each spot of the picture its own character's prompt."""

    def __init__(self, left_embeds, right_embeds, owners: OwnerMap, shared_weight: float, contrast: float = 0.0):
        self.left_embeds = left_embeds
        self.right_embeds = right_embeds
        self.owners = owners
        self.shared_weight = shared_weight
        self.contrast = contrast
        self.attend = AttnProcessor2_0()  # ordinary cross-attention

    def __call__(self, attn, hidden_states, encoder_hidden_states=None, attention_mask=None, temb=None, **kwargs):
        shared = self.attend(attn, hidden_states, encoder_hidden_states, attention_mask, temb)
        # The batch is [negative, positive], or only [positive] without guidance: the character
        # prompts apply to the last one.
        picture = hidden_states[-1:]
        left = self.attend(attn, picture, self.left_embeds.to(picture))
        right = self.attend(attn, picture, self.right_embeds.to(picture))
        right_share = self.owners.share(picture.shape[1], left)
        # Shares below 0 and above 1 also push each spot away from the other character's prompt.
        right_share = 0.5 + (right_share - 0.5) * (1 + 2 * self.contrast)
        characters = left * (1 - right_share) + right * right_share
        positive = shared[-1:] * self.shared_weight + characters * (1 - self.shared_weight)
        return torch.cat([shared[:-1], positive])


class PairSelfAttention:
    """
    Self-attention that can tell an OwnerMap which spots belong together (`votes`), and that keeps
    the two characters from copying each other's looks: for the first `apart_steps` steps, spots
    of different owners see less of each other (`apart`: how much less).
    """

    def __init__(self, owners: OwnerMap, votes: bool, apart: float, apart_steps: int):
        self.owners = owners
        self.votes = votes
        self.apart = apart
        self.apart_steps = apart_steps
        self.attend = AttnProcessor2_0()

    def __call__(self, attn, hidden_states, encoder_hidden_states=None, attention_mask=None, temb=None, **kwargs):
        if self.votes:
            self.owners.vote(attn, hidden_states[-1:])
        plain = self.attend(attn, hidden_states, encoder_hidden_states, attention_mask, temb)
        if not self.apart or self.owners.step >= self.apart_steps:
            return plain
        return torch.cat([plain[:-1], self._attend_apart(attn, hidden_states[-1:])])

    def _attend_apart(self, attn, picture: torch.Tensor) -> torch.Tensor:
        tokens = picture.shape[1]
        query, key, value = (
            layer(picture).view(1, tokens, attn.heads, -1).transpose(1, 2)
            for layer in (attn.to_q, attn.to_k, attn.to_v)
        )
        share = self.owners.share(tokens, picture).flatten()
        penalty = -self.apart * (share[:, None] - share[None, :]).abs()  # [tokens, tokens]
        seen = F.scaled_dot_product_attention(query, key, value, attn_mask=penalty.to(query.dtype))
        return attn.to_out[1](attn.to_out[0](seen.transpose(1, 2).flatten(2)))


@contextmanager
def two_characters(pipe, left_embeds, right_embeds, width: int, height: int,
                   shared_weight: float = SHARED_WEIGHT, fade_width: float = FADE_WIDTH, follow: float = FOLLOW,
                   stacked: bool = False, border: float = 0.5, spread: float = 0.0, contrast: float = 0.0, bodies: int = 0,
                   apart: float = 0.0, apart_steps: int = 12):
    """
    While this is active, `pipe` draws two separate characters. Always switched off after.

    Being compared, off by default:
      stacked       the first character starts in the top half and the second below, for poses
                    with one above the other (otherwise left and right)
      border        where the two parts meet: 0.33 gives the first character a third of the picture
      spread        0 to 1: how much the border follows itself from step to step rather than the halves
      bodies        gives whole bodies one owner; the number of rounds, e.g. 30 (replaces `spread`)
      contrast      pushes each character away from the other's prompt, e.g. 0.3
      apart         how much less the two see of each other in self-attention, e.g. 4, for the
                    first `apart_steps` steps
    """
    owners = OwnerMap(width, height, fade_width, follow, bool(stacked), border, spread, int(bodies))
    for_characters = CharacterAttention(left_embeds, right_embeds, owners, shared_weight, contrast)

    def processor_for(name: str, processor):
        # "attn2" layers look at the prompt; "attn1" layers are the picture looking at itself.
        if name.endswith("attn2.processor"):
            return for_characters
        votes = bool(follow) and name.startswith(BODY_LAYERS)
        return PairSelfAttention(owners, votes, apart, apart_steps) if votes or apart else processor

    original = dict(pipe.unet.attn_processors)
    pipe.unet.set_attn_processor({name: processor_for(name, each) for name, each in original.items()})
    step_hook = pipe.unet.register_forward_pre_hook(lambda *_: owners.next_step())
    try:
        yield owners
    finally:
        step_hook.remove()
        pipe.unet.set_attn_processor(original)
