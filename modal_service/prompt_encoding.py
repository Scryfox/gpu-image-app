"""
Long prompts and (word:1.2) weights for Stable Diffusion XL, the way Civitai, ComfyUI and
AUTOMATIC1111 handle them.

Plain diffusers reads only the first 77 tokens of a prompt (about 75 words and pieces) and
silently drops the rest; it also treats "(word:1.2)" as literal text. This module instead:

  1. Splits the prompt into (text, weight) pieces:
       (word)      x1.1        ((word))   x1.21      [word]  /1.1
       (word:1.4)  x1.4        \\( \\)     literal brackets
  2. Tokenizes the whole prompt and cuts it into chunks of 75 tokens, preferring to cut just
     after a comma so tags aren't split across chunks. The word BREAK (in capitals) starts a
     new chunk, as in A1111.
  3. Encodes every chunk with both SDXL text encoders (penultimate layer, as SDXL is trained),
     scales each token by its weight while keeping the overall mean (as A1111 does), and joins
     the chunks into one long sequence the image model reads in full.

Use:
    embeds = encode_prompts(pipe, prompt, negative_prompt)
    pipe(**embeds, width=..., height=..., ...)   # instead of prompt=..., negative_prompt=...
"""

import re

import torch

# CLIP reads 77 tokens at a time: a start token, 75 prompt tokens and an end token.
CHUNK_TOKENS = 75
# When a chunk is full, cut after the last comma if it's within this many tokens of the end.
COMMA_LOOKBACK = 20
# Plain brackets strengthen or weaken by this factor, as in A1111.
BRACKET_FACTOR = 1.1
# "BREAK" on its own (with optional commas around it) forces a new chunk.
_BREAK = re.compile(r"[\s,]*\bBREAK\b[\s,]*")

# Pieces of prompt syntax, in order of priority.
_SYNTAX = re.compile(
    r"""
    \\[()\[\]\\]               # an escaped bracket or backslash: literal text
  | \(                         # open a strengthening group
  | \[                         # open a weakening group
  | :\s*([+-]?[.\d]+)\s*\)     # ":1.3)" closes a group with an explicit weight
  | \)                         # close a strengthening group
  | \]                         # close a weakening group
  | [^\\()\[\]:]+              # ordinary text
  | :                          # a colon that isn't a weight
    """,
    re.VERBOSE,
)


def parse_weights(text: str) -> list[tuple[str, float]]:
    """Splits A1111-style prompt text into (text, weight) pieces. Unclosed groups run to the end."""
    pieces: list[list] = []        # [text, weight], weights multiplied as groups close
    open_round: list[int] = []     # index in `pieces` where each open "(" group starts
    open_square: list[int] = []    # same for "["

    def scale(start: int, factor: float) -> None:
        for piece in pieces[start:]:
            piece[1] *= factor

    for match in _SYNTAX.finditer(text):
        token, weight = match.group(0), match.group(1)
        if token.startswith("\\"):
            pieces.append([token[1:], 1.0])
        elif token == "(":
            open_round.append(len(pieces))
        elif token == "[":
            open_square.append(len(pieces))
        elif weight is not None and open_round:
            try:
                scale(open_round.pop(), float(weight))
            except ValueError:  # e.g. ":1.2.3)": keep the text as written
                pieces.append([token, 1.0])
        elif token == ")" and open_round:
            scale(open_round.pop(), BRACKET_FACTOR)
        elif token == "]" and open_square:
            scale(open_square.pop(), 1 / BRACKET_FACTOR)
        else:
            pieces.append([token, 1.0])

    # Groups left open apply to everything after them.
    for start in open_round:
        scale(start, BRACKET_FACTOR)
    for start in open_square:
        scale(start, 1 / BRACKET_FACTOR)

    # Merge neighbours with the same weight, and drop empty text.
    merged: list[tuple[str, float]] = []
    for piece_text, piece_weight in pieces:
        if not piece_text:
            continue
        if merged and merged[-1][1] == piece_weight:
            merged[-1] = (merged[-1][0] + piece_text, piece_weight)
        else:
            merged.append((piece_text, piece_weight))
    return merged


def tokenize_weighted(tokenizer, text: str) -> tuple[list[int], list[float]]:
    """Token ids for the whole prompt (no start/end tokens, no length limit), with a weight per token."""
    ids: list[int] = []
    weights: list[float] = []
    for piece_text, piece_weight in parse_weights(text):
        piece_ids = tokenizer(piece_text, add_special_tokens=False, truncation=False).input_ids
        ids += piece_ids
        weights += [piece_weight] * len(piece_ids)
    return ids, weights


def split_into_chunks(ids: list[int], weights: list[float], comma_id: int) -> list[tuple[list[int], list[float]]]:
    """Cuts the tokens into chunks of at most 75, preferring to cut right after a comma."""
    chunks = []
    start = 0
    while len(ids) - start > CHUNK_TOKENS:
        end = start + CHUNK_TOKENS
        window = ids[end - COMMA_LOOKBACK:end]
        if comma_id in window:
            # Cut after the last comma in the window, so a tag isn't split in two.
            end = end - COMMA_LOOKBACK + (len(window) - 1 - window[::-1].index(comma_id)) + 1
        chunks.append((ids[start:end], weights[start:end]))
        start = end
    chunks.append((ids[start:], weights[start:]))  # the rest (may be empty for an empty prompt)
    return chunks


def frame_chunk(tokenizer, chunk_ids: list[int], chunk_weights: list[float]) -> tuple[list[int], list[float]]:
    """Adds the start and end tokens and pads to 77, the length CLIP expects."""
    length = CHUNK_TOKENS + 2
    ids = [tokenizer.bos_token_id] + chunk_ids + [tokenizer.eos_token_id]
    weights = [1.0] + chunk_weights + [1.0]
    ids += [tokenizer.pad_token_id] * (length - len(ids))
    weights += [1.0] * (length - len(weights))
    return ids, weights


def _encode_chunk(pipe, ids_1: list[int], ids_2: list[int], weights: list[float]):
    """One 77-token chunk through both text encoders. Returns (embeddings [1,77,2048], pooled [1,1280])."""
    device = pipe.text_encoder.device
    out_1 = pipe.text_encoder(torch.tensor([ids_1], device=device), output_hidden_states=True)
    out_2 = pipe.text_encoder_2(torch.tensor([ids_2], device=device), output_hidden_states=True)
    # SDXL reads the penultimate layer of both encoders (what Civitai calls "clip skip 2").
    embeds = torch.cat([out_1.hidden_states[-2], out_2.hidden_states[-2]], dim=-1)
    pooled = out_2[0]  # the second encoder's projected summary of the text

    # Apply the weights, then restore the original mean so weights change emphasis, not
    # overall strength (A1111's method).
    if any(w != 1.0 for w in weights):
        original_mean = embeds.float().mean()
        embeds = embeds * torch.tensor(weights, device=device, dtype=embeds.dtype)[None, :, None]
        embeds = embeds * (original_mean / embeds.float().mean()).to(embeds.dtype)
    return embeds, pooled


def _chunks_for(pipe, text: str) -> list[tuple[list[int], list[int], list[float]]]:
    """The prompt as framed chunks: (ids for encoder 1, ids for encoder 2, weights)."""
    tok_1, tok_2 = pipe.tokenizer, pipe.tokenizer_2
    comma_id = tok_1(",", add_special_tokens=False).input_ids[0]
    # Each part between BREAKs gets its own chunks; an empty prompt still makes one empty chunk.
    parts = [part for part in _BREAK.split(text) if part.strip()] or [""]
    framed = []
    for part in parts:
        ids, weights = tokenize_weighted(tok_1, part)
        for chunk_ids, chunk_weights in split_into_chunks(ids, weights, comma_id):
            # Both SDXL tokenizers share one vocabulary; only their padding token differs.
            ids_1, framed_weights = frame_chunk(tok_1, chunk_ids, chunk_weights)
            ids_2, _ = frame_chunk(tok_2, chunk_ids, chunk_weights)
            framed.append((ids_1, ids_2, framed_weights))
    return framed


@torch.no_grad()
def encode_prompts(pipe, prompt: str, negative_prompt: str) -> dict:
    """
    Embeddings for the prompt and negative prompt, of any length, ready to pass to an SDXL pipeline.
    Both are given the same number of chunks, as the pipeline needs them to match.
    """
    positive = _chunks_for(pipe, prompt)
    negative = _chunks_for(pipe, negative_prompt or "")
    empty = _chunks_for(pipe, "")[0]
    count = max(len(positive), len(negative))
    positive += [empty] * (count - len(positive))
    negative += [empty] * (count - len(negative))

    def encode(chunks):
        parts = [_encode_chunk(pipe, ids_1, ids_2, weights) for ids_1, ids_2, weights in chunks]
        embeds = torch.cat([embeds for embeds, _ in parts], dim=1)
        pooled = parts[0][1]  # the summary of the first chunk, as A1111 and ComfyUI use
        return embeds, pooled

    prompt_embeds, pooled = encode(positive)
    negative_embeds, negative_pooled = encode(negative)
    return {
        "prompt_embeds": prompt_embeds,
        "pooled_prompt_embeds": pooled,
        "negative_prompt_embeds": negative_embeds,
        "negative_pooled_prompt_embeds": negative_pooled,
    }
