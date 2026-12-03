#!/usr/bin/env python3
"""
StudyMedia Phase 3 — Local Kokoro-82M AI Dubbing Worker

Reads a JSON job payload (file path in argv[1] or stdin):
  { vtt, sourceLang, targetLang, voice, totalDurationSec, outputPath, modelDir?, ffmpegPath? }

Emits newline-delimited JSON progress updates to stdout:
  {"phase": "Synthesizing 24/80", "percent": 38}

Produces a timeline-aligned 128kbps mono MP3 at outputPath.
"""

import html
import json
import math
import os
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

import numpy as np

SAMPLE_RATE = 24000
MAX_ATEMPO_SPEED = 1.35

DEFAULT_VOICES = {
    "es": "ef_dora",
    "en": "af_heart",
    "fr": "ff_siwis",
    "pt": "pf_dora",
}

KOKORO_LANG_MAP = {
    "en": "en-us",
    "en-us": "en-us",
    "en-gb": "en-gb",
    "es": "es",
    "fr": "fr-fr",
    "pt": "pt-br",
}

LANG_NAMES = {
    "en": "English",
    "es": "Spanish",
    "fr": "French",
    "pt": "Portuguese",
}


def emit(phase: str, percent: float, **extra):
    payload = {"phase": phase, "percent": round(max(0.0, min(100.0, float(percent))), 1)}
    payload.update(extra)
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def base_lang(code: str) -> str:
    if not code:
        return "en"
    return str(code).strip().lower().split("-")[0].split("_")[0] or "en"


def parse_timestamp(ts: str) -> float:
    ts = ts.strip().replace(",", ".")
    parts = ts.split(":")
    try:
        if len(parts) == 3:
            return int(parts[0]) * 3600 + int(parts[1]) * 60 + float(parts[2])
        if len(parts) == 2:
            return int(parts[0]) * 60 + float(parts[1])
        return float(parts[0])
    except ValueError:
        return 0.0


def clean_cue_text(raw: str) -> str:
    # Strip VTT/HTML tags (<c>, <00:01:02.000>, <i>, etc.)
    text = re.sub(r"<[^>]+>", " ", raw)
    text = html.unescape(text)
    # Remove bracketed sound effects like [Music], [Applause], (laughter)
    text = re.sub(r"\[[^\]]*\]", " ", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text


def strip_rolling_overlap(prev_text: str, curr_text: str) -> str:
    """Remove YouTube rolling auto-caption overlap where curr starts with the tail of prev."""
    if not prev_text or not curr_text:
        return curr_text

    p_low = prev_text.lower()
    c_low = curr_text.lower()

    if c_low == p_low or p_low.endswith(c_low):
        return ""
    if c_low.startswith(p_low):
        return curr_text[len(prev_text):].strip(" -.,;:")

    prev_words = prev_text.split()
    curr_words = curr_text.split()
    max_overlap = min(len(prev_words), len(curr_words), 14)

    for k in range(max_overlap, 1, -1):
        p_tail = [w.lower().strip(".,?!;:\"'") for w in prev_words[-k:]]
        c_head = [w.lower().strip(".,?!;:\"'") for w in curr_words[:k]]
        if p_tail == c_head:
            remainder = " ".join(curr_words[k:]).strip()
            return remainder

    return curr_text


def parse_and_merge_vtt(vtt_text: str):
    """
    Parse WebVTT cues, deduplicate rolling YouTube auto-caption overlaps,
    and merge short fragments into natural sentence-level segments.
    Returns list of dicts: { "start": float, "end": float, "text": str }.
    """
    lines = vtt_text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    time_re = re.compile(
        r"(\d{1,2}:)?\d{2}:\d{2}[.,]\d{3}\s*-->\s*(\d{1,2}:)?\d{2}:\d{2}[.,]\d{3}"
    )

    raw_cues = []
    i = 0
    n = len(lines)
    while i < n:
        line = lines[i].strip()
        if time_re.search(line):
            parts = line.split("-->")
            start = parse_timestamp(parts[0].strip().split()[0])
            end = parse_timestamp(parts[1].strip().split()[0])
            i += 1
            text_lines = []
            while i < n and lines[i].strip() != "":
                text_lines.append(lines[i].strip())
                i += 1
            cleaned = clean_cue_text(" ".join(text_lines))
            if cleaned and end > start:
                raw_cues.append({"start": start, "end": end, "text": cleaned})
        else:
            i += 1

    if not raw_cues:
        return []

    # Step 1: Deduplicate rolling lines
    deduped = []
    last_full_text = ""
    for cue in raw_cues:
        new_part = strip_rolling_overlap(last_full_text, cue["text"])
        last_full_text = cue["text"]
        if new_part:
            deduped.append({"start": cue["start"], "end": cue["end"], "text": new_part})

    if not deduped:
        return []

    # Step 2: Merge short fragments into natural sentence-level segments
    merged = []
    cur = dict(deduped[0])
    for nxt in deduped[1:]:
        gap = nxt["start"] - cur["end"]
        ends_sentence = bool(re.search(r"[.!?…]\s*$", cur["text"]))
        combined_len = len(cur["text"]) + 1 + len(nxt["text"])
        combined_dur = nxt["end"] - cur["start"]

        should_split = (
            ends_sentence
            or gap > 0.75
            or combined_len > 210
            or combined_dur > 12.0
        )

        if should_split:
            merged.append(cur)
            cur = dict(nxt)
        else:
            cur["text"] = f"{cur['text']} {nxt['text']}".strip()
            cur["end"] = max(cur["end"], nxt["end"])

    merged.append(cur)
    return [seg for seg in merged if seg["text"].strip()]


def pick_ollama_model(base_url: str) -> str:
    env_model = os.environ.get("OLLAMA_MODEL", "").strip()
    req = urllib.request.Request(f"{base_url}/api/tags", method="GET")
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except Exception as exc:
        raise RuntimeError(
            "Local Ollama is offline (http://127.0.0.1:11434) and no native target-language "
            "captions exist for this lecture. Start Ollama to enable AI translation."
        ) from exc

    models = [m.get("name", "") for m in data.get("models", []) if m.get("name")]
    if not models:
        raise RuntimeError(
            "Ollama is running but has no models installed. Run `ollama pull qwen2.5:7b` "
            "(or another chat model) to enable cross-language AI dubbing."
        )

    if env_model and env_model in models:
        return env_model

    # Prefer fast instruction-following multilingual models if installed
    preferred_prefixes = ("qwen", "llama3", "gemma", "mistral", "phi", "deepseek")
    for pref in preferred_prefixes:
        for m in models:
            if m.lower().startswith(pref):
                return m
    return models[0]


def translate_segments_ollama(segments, source_lang: str, target_lang: str):
    ollama_url = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434").rstrip("/")
    model = pick_ollama_model(ollama_url)
    src_name = LANG_NAMES.get(base_lang(source_lang), source_lang)
    tgt_name = LANG_NAMES.get(base_lang(target_lang), target_lang)

    batch_size = 10
    total_batches = math.ceil(len(segments) / batch_size)
    translated = []

    for b_idx in range(total_batches):
        batch = segments[b_idx * batch_size : (b_idx + 1) * batch_size]
        pct = 8 + (b_idx / max(1, total_batches)) * 18
        emit(f"Translating to {tgt_name} ({b_idx + 1}/{total_batches})...", pct)

        numbered_lines = "\n".join(f"[{idx + 1}] {seg['text']}" for idx, seg in enumerate(batch))
        prompt = (
            f"Translate the following spoken lecture transcript lines from {src_name} to natural, "
            f"concise spoken {tgt_name} suitable for voiceover dubbing. "
            f"Keep the exact same line count and [N] numbering prefix. "
            f"Output ONLY the translated lines with [N] prefixes, no explanations.\n\n"
            f"{numbered_lines}"
        )

        body = json.dumps(
            {
                "model": model,
                "prompt": prompt,
                "stream": False,
                "options": {"temperature": 0.2},
            }
        ).encode("utf-8")

        req = urllib.request.Request(
            f"{ollama_url}/api/generate",
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=120) as resp:
                res_data = json.loads(resp.read().decode("utf-8"))
        except Exception as exc:
            raise RuntimeError(f"Ollama translation request failed: {exc}") from exc

        raw_out = (res_data.get("response") or "").strip()
        parsed_map = {}
        for line in raw_out.splitlines():
            m = re.match(r"^\s*\[(\d+)\]\s*(.+)$", line)
            if m:
                parsed_map[int(m.group(1))] = m.group(2).strip()

        for idx, seg in enumerate(batch):
            new_seg = dict(seg)
            new_text = parsed_map.get(idx + 1)
            if new_text:
                new_seg["text"] = new_text
            translated.append(new_seg)

    return translated


def resolve_kokoro_models(explicit_dir: str = ""):
    candidates = []
    if explicit_dir:
        candidates.append(Path(explicit_dir))
    env_dir = os.environ.get("KOKORO_MODEL_DIR", "").strip()
    if env_dir:
        candidates.append(Path(env_dir))
    candidates.append(Path(__file__).resolve().parent / "models")

    for d in candidates:
        model_path = d / "kokoro-v1.0.onnx"
        voices_path = d / "voices-v1.0.bin"
        if model_path.is_file() and voices_path.is_file():
            return str(model_path), str(voices_path)

    searched = ", ".join(str(c) for c in candidates)
    raise RuntimeError(
        f"Kokoro-82M ONNX weights (kokoro-v1.0.onnx & voices-v1.0.bin) not found. "
        f"Searched: {searched}"
    )


def find_ffmpeg_binary(explicit_path: str = "") -> str:
    if explicit_path and os.path.isfile(explicit_path):
        return explicit_path
    env_ff = os.environ.get("FFMPEG_PATH", "").strip()
    if env_ff:
        if os.path.isfile(env_ff):
            return env_ff
        candidate = os.path.join(env_ff, "ffmpeg.exe" if os.name == "nt" else "ffmpeg")
        if os.path.isfile(candidate):
            return candidate
    found = shutil.which("ffmpeg")
    if found:
        return found
    raise RuntimeError("ffmpeg binary not found in PATH or FFMPEG_PATH.")


def encode_mp3_from_float32(samples: np.ndarray, output_path: str, ffmpeg_bin: str):
    clipped = np.clip(samples, -0.98, 0.98).astype("<f4", copy=False)
    cmd = [
        ffmpeg_bin,
        "-y",
        "-loglevel",
        "error",
        "-f",
        "f32le",
        "-ar",
        str(SAMPLE_RATE),
        "-ac",
        "1",
        "-i",
        "pipe:0",
        "-codec:a",
        "libmp3lame",
        "-b:a",
        "128k",
        "-ac",
        "1",
        output_path,
    ]
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    _, stderr_bytes = proc.communicate(input=clipped.tobytes())
    if proc.returncode != 0 or not os.path.isfile(output_path):
        err_msg = stderr_bytes.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"ffmpeg MP3 encoding failed: {err_msg or f'exit {proc.returncode}'}")


def main():
    try:
        if len(sys.argv) > 1 and os.path.isfile(sys.argv[1]):
            with open(sys.argv[1], "r", encoding="utf-8-sig") as fh:
                payload = json.load(fh)
        else:
            payload = json.load(sys.stdin)

        vtt = payload.get("vtt") or ""
        source_lang = payload.get("sourceLang") or "en"
        target_lang = payload.get("targetLang") or source_lang
        requested_voice = (payload.get("voice") or "").strip()
        total_duration_sec = float(payload.get("totalDurationSec") or 0.0)
        output_path = payload.get("outputPath")
        model_dir = payload.get("modelDir") or ""
        ffmpeg_path = payload.get("ffmpegPath") or ""

        if not vtt.strip():
            raise RuntimeError("No WebVTT captions provided for AI dubbing.")
        if not output_path:
            raise RuntimeError("Missing outputPath in dub job payload.")

        ffmpeg_bin = find_ffmpeg_binary(ffmpeg_path)

        # Step A: Clean & merge WebVTT cues
        emit("Cleaning & merging captions...", 5)
        segments = parse_and_merge_vtt(vtt)
        if not segments:
            raise RuntimeError("Could not parse any spoken cues from the provided captions.")

        # Step B: Translate via local Ollama ONLY when sourceLang !== targetLang
        src_base = base_lang(source_lang)
        tgt_base = base_lang(target_lang)
        if src_base != tgt_base:
            segments = translate_segments_ollama(segments, src_base, tgt_base)

        # Step C: Load Kokoro-82M ONNX model
        emit("Loading Kokoro-82M voice model...", 28)
        model_path, voices_path = resolve_kokoro_models(model_dir)

        from kokoro_onnx import Kokoro

        kokoro = Kokoro(model_path, voices_path)

        voice = requested_voice or DEFAULT_VOICES.get(tgt_base, "af_heart")
        kokoro_lang = KOKORO_LANG_MAP.get(target_lang.lower(), KOKORO_LANG_MAP.get(tgt_base, "en-us"))
        if voice.startswith("bf_") or voice.startswith("bm_"):
            kokoro_lang = "en-gb"

        # Pre-allocate single 24kHz float32 master timeline buffer
        last_end = max((s["end"] for s in segments), default=0.0)
        master_sec = max(total_duration_sec, last_end + 1.5, 2.0)
        master = np.zeros(int(math.ceil(master_sec * SAMPLE_RATE)), dtype=np.float32)

        total_segs = len(segments)
        cursor_end_sample = 0
        fade_samples = int(0.005 * SAMPLE_RATE)  # 5ms anti-click fade

        for idx, seg in enumerate(segments):
            pct = 30.0 + (idx / max(1, total_segs)) * 62.0
            emit(f"Synthesizing {idx + 1}/{total_segs}", pct)

            text = seg["text"].strip()
            if not text:
                continue

            start_sec = max(0.0, float(seg["start"]))
            next_start = (
                float(segments[idx + 1]["start"])
                if idx + 1 < total_segs
                else max(float(seg["end"]), master_sec - 0.25)
            )
            window_sec = max(1.0, next_start - start_sec - 0.05)

            try:
                samples, sr = kokoro.create(text, voice=voice, speed=1.0, lang=kokoro_lang)
            except Exception:
                # Fallback to default voice if requested voice code is missing
                fallback_voice = DEFAULT_VOICES.get(tgt_base, "af_heart")
                samples, sr = kokoro.create(text, voice=fallback_voice, speed=1.0, lang=kokoro_lang)

            if samples is None or len(samples) == 0:
                continue

            samples = np.asarray(samples, dtype=np.float32)
            clip_dur = len(samples) / float(sr or SAMPLE_RATE)

            # Anti-drift check: gently speed up (up to 1.35x) if synthesized speech exceeds its window
            if clip_dur > window_sec * 1.05:
                needed_speed = min(MAX_ATEMPO_SPEED, round(clip_dur / window_sec, 2))
                if needed_speed > 1.04:
                    try:
                        fast_samples, _ = kokoro.create(
                            text, voice=voice, speed=needed_speed, lang=kokoro_lang
                        )
                        if fast_samples is not None and len(fast_samples) > 0:
                            samples = np.asarray(fast_samples, dtype=np.float32)
                    except Exception:
                        pass

            # Tiny 5ms fade-in/out to prevent clicks at boundaries
            if len(samples) > fade_samples * 2:
                ramp = np.linspace(0.0, 1.0, fade_samples, dtype=np.float32)
                samples[:fade_samples] *= ramp
                samples[-fade_samples:] *= ramp[::-1]

            start_sample = int(start_sec * SAMPLE_RATE)
            # Never start earlier than previous clip end (prevent overlapping voices),
            # but allow tiny 40ms grace so natural timing stays tight
            if start_sample < cursor_end_sample:
                start_sample = cursor_end_sample

            end_sample = start_sample + len(samples)
            if end_sample > len(master):
                extra = np.zeros(end_sample - len(master) + SAMPLE_RATE, dtype=np.float32)
                master = np.concatenate([master, extra])

            master[start_sample:end_sample] += samples
            cursor_end_sample = end_sample

        emit("Encoding 128kbps MP3...", 94)
        encode_mp3_from_float32(master, output_path, ffmpeg_bin)

        size_bytes = os.path.getsize(output_path)
        emit("Ready", 100, sizeBytes=size_bytes)
    except Exception as exc:
        sys.stderr.write(f"DUB_ERROR: {exc}\n")
        sys.stderr.flush()
        sys.exit(1)


if __name__ == "__main__":
    main()
