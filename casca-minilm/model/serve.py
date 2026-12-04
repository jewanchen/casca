"""
MiniLM Inference — classify prompts into HIGH / MED / LOW.

Loads a fine-tuned checkpoint (or base model if no checkpoint).
Provides predict(prompt) → { label, confidence, probabilities }.
"""

import os
import json
import time
import torch
import numpy as np
from transformers import AutoModelForSequenceClassification, AutoTokenizer, BertTokenizerFast

LABEL_MAP = {0: "HIGH", 1: "MED", 2: "LOW"}
LABEL_TO_ID = {"HIGH": 0, "MED": 1, "LOW": 2}

_tokenizer = None
_model = None
_device = None

# How to encode inputs for the loaded checkpoint. A checkpoint may carry a
# `casca_serve.json` marker file; without it the legacy behaviour below applies
# unchanged (BertTokenizerFast, pad to 256, context = previous turn, 80 tokens).
# Encoding therefore follows the active checkpoint: switching versions back
# also switches the encoding back. Contract 2026-12-04_airoute-l2-golive-e5.
_LEGACY_CFG = {"tokenizer": "bert", "max_len": 256, "ctx": "prev_turn", "ctx_tokens": 80, "pad": True}
_cfg = dict(_LEGACY_CFG)


def _read_serve_cfg(checkpoint_path: str | None) -> dict:
    cfg = dict(_LEGACY_CFG)
    if not checkpoint_path:
        return cfg
    marker = os.path.join(checkpoint_path, "casca_serve.json")
    if not os.path.isfile(marker):
        return cfg
    with open(marker, encoding="utf-8") as f:
        data = json.load(f)
    if data.get("tokenizer") not in ("auto", "bert"):
        raise ValueError(f"casca_serve.json: bad tokenizer {data.get('tokenizer')!r}")
    if data.get("ctx") not in ("user_turns", "prev_turn"):
        raise ValueError(f"casca_serve.json: bad ctx {data.get('ctx')!r}")
    cfg.update({
        "tokenizer": data["tokenizer"],
        "ctx": data["ctx"],
        "max_len": int(data.get("max_len", cfg["max_len"])),
        "ctx_tokens": int(data.get("ctx_tokens", cfg["ctx_tokens"])),
        "pad": bool(data.get("pad", cfg["pad"])),
    })
    return cfg


def load_model(checkpoint_path: str | None = None):
    """Load or reload model from checkpoint (or base model)."""
    global _tokenizer, _model, _device, _cfg

    model_name = checkpoint_path or os.getenv(
        "MODEL_NAME", "microsoft/MiniLM-L6-H384-uncased"
    )
    num_labels = int(os.getenv("NUM_LABELS", "3"))

    _device = torch.device("cuda" if torch.cuda.is_available() else "cpu")

    # Force the Rust tokenizer. AutoTokenizer.from_pretrained(..., use_fast=True)
    # was not upgrading because tokenizer_config.json hard-codes
    # `"tokenizer_class": "BertTokenizer"`. Bypass class resolution by using
    # BertTokenizerFast directly — MiniLM is BERT-family so this is safe.
    # Load into locals first and swap at the end, so a failed load (bad marker,
    # missing files) leaves the previously loaded model serving.
    cfg = _read_serve_cfg(checkpoint_path)
    if cfg["tokenizer"] == "auto":
        tokenizer = AutoTokenizer.from_pretrained(model_name)
    else:
        tokenizer = BertTokenizerFast.from_pretrained(model_name)
    model = AutoModelForSequenceClassification.from_pretrained(
        model_name,
        num_labels=num_labels,
        ignore_mismatched_sizes=True,
    )
    model.to(_device)
    model.eval()
    _tokenizer, _model, _cfg = tokenizer, model, cfg

    print(
        f"[minilm] Model loaded: {model_name} → {_device} "
        f"tokenizer={type(_tokenizer).__name__} serve_cfg={_cfg}",
        flush=True,
    )
    return True


# Token budget when context_prompt is supplied. Tokenizer pair encoding will
# truncate the longer-of-the-two when total exceeds max_length=256; we further
# cap context_prompt at CONTEXT_MAX_TOKENS to keep ≥175 tokens for the current
# prompt. See contract 2026-05-19_l2-multi-turn-context.md §schema_assumptions.
CONTEXT_MAX_TOKENS = 80


def predict(prompt: str, context_prompt: str | None = None,
            context_user_turns: list[str] | None = None) -> dict:
    """
    Classify a single prompt (optionally with previous-turn context).

    When ``context_prompt`` is provided and non-empty, the tokenizer encodes
    the input as a (context, prompt) pair so the model sees the previous
    turn followed by ``[SEP]`` then the current turn. Empty / None ⇒ behaves
    identically to the legacy single-input path.

    L2 receives raw previous-turn text only. Structured session metadata
    (lastTier, convMode, fragmentStreak, …) is consumed by L1.

    Returns:
        {
            "label": "HIGH" | "MED" | "LOW",
            "confidence": float (0.0-1.0, softmax probability of top class),
            "probabilities": { "HIGH": float, "MED": float, "LOW": float }
        }
    """
    if _model is None or _tokenizer is None:
        raise RuntimeError("Model not loaded. Call load_model() first.")

    _t0 = time.perf_counter()

    if _cfg["ctx"] == "user_turns":
        # Multilingual checkpoints: context = the user's previous two messages
        # joined by a newline, last `ctx_tokens` tokens kept; no padding.
        # Must stay identical to train_ctx.py / predict_ctx.py.
        turns = [t for t in (context_user_turns or []) if isinstance(t, str) and t.strip()]
        ctx_text = "\n".join(turns[-2:]) if turns else ""
        has_context = bool(ctx_text)
        pad = "max_length" if _cfg["pad"] else False
        if has_context:
            ctx_ids = _tokenizer.encode(ctx_text, add_special_tokens=False)[-_cfg["ctx_tokens"]:]
            inputs = _tokenizer(
                _tokenizer.decode(ctx_ids),
                prompt,
                return_tensors="pt",
                truncation="only_second",
                max_length=_cfg["max_len"],
                padding=pad,
            )
        else:
            inputs = _tokenizer(
                prompt,
                return_tensors="pt",
                truncation=True,
                max_length=_cfg["max_len"],
                padding=pad,
            )
        return _forward(inputs, has_context, _t0)

    has_context = isinstance(context_prompt, str) and context_prompt.strip()

    if has_context:
        # Pre-truncate context_prompt from the LEFT so the most-recent
        # tokens (closest to the [SEP]) are preserved — those are the ones
        # the current prompt is responding to.
        ctx_ids = _tokenizer.encode(
            context_prompt,
            add_special_tokens=False,
            truncation=True,
            max_length=CONTEXT_MAX_TOKENS,
        )
        ctx_text = _tokenizer.decode(ctx_ids, skip_special_tokens=True)
        inputs = _tokenizer(
            ctx_text,
            prompt,
            return_tensors="pt",
            truncation="only_second",  # if total > 256, truncate the current prompt, not context
            max_length=256,
            padding="max_length",
        )
    else:
        inputs = _tokenizer(
            prompt,
            return_tensors="pt",
            truncation=True,
            max_length=256,
            padding="max_length",
        )
    return _forward(inputs, has_context, _t0)


def _forward(inputs, has_context, _t0) -> dict:
    inputs = {k: v.to(_device) for k, v in inputs.items()}
    _t1 = time.perf_counter()

    with torch.no_grad():
        outputs = _model(**inputs)
        logits = outputs.logits[0]
        probs = torch.softmax(logits, dim=-1).cpu().numpy()
    _t2 = time.perf_counter()

    top_idx = int(np.argmax(probs))
    label = LABEL_MAP[top_idx]
    confidence = float(probs[top_idx])

    probabilities = {LABEL_MAP[i]: float(probs[i]) for i in range(len(probs))}
    _t3 = time.perf_counter()

    # Latency breakdown — single log line per /predict call.
    # tok = tokenizer encode + device move
    # fwd = torch forward + softmax + .cpu() (the heavy part)
    # post = argmax + dict build
    print(
        f"[predict] tok={(_t1-_t0)*1000:.0f}ms fwd={(_t2-_t1)*1000:.0f}ms "
        f"post={(_t3-_t2)*1000:.0f}ms total={(_t3-_t0)*1000:.0f}ms "
        f"ctx={'Y' if has_context else 'N'} lbl={label}",
        flush=True,
    )

    return {
        "label": label,
        "confidence": confidence,
        "probabilities": probabilities,
    }
