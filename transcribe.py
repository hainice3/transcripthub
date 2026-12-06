#!/usr/bin/env python3
"""Transcribe an audio/video file with faster-whisper (tiny model) and print JSON segments.
Used only for Instagram reels that have no captions. Requires: pip install faster-whisper"""
import sys, json
try:
    from faster_whisper import WhisperModel
except ImportError:
    print(json.dumps({"segments": [], "error": "faster-whisper not installed"}))
    sys.exit(0)

model = WhisperModel("tiny", device="cpu", compute_type="int8")
segments, info = model.transcribe(sys.argv[1], vad_filter=True)
out = [{"start": round(s.start, 2), "dur": round(s.end - s.start, 2), "text": s.text.strip()} for s in segments]
print(json.dumps({"language": info.language, "segments": out}))
