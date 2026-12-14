"""Build the ES2002a search index and browser audio from the official AMI release."""
import argparse
import json
import math
import subprocess
import sys
import wave
from array import array
from pathlib import Path
from zipfile import ZipFile

from processing.meetings.alignment import SpeakerTimeline

ROOT = Path(__file__).resolve().parents[2]
MEETING = "ES2002a"
SPEAKERS = "ABCD"


def audio_envelope(source):
    with wave.open(str(source)) as audio:
        if (audio.getnchannels(), audio.getsampwidth()) != (1, 2):
            raise ValueError("Expected AMI's mono 16-bit PCM headset mix")
        frames = audio.getnframes()
        # 25 ms per bin resolves short events in a 30-second viewport.
        bins = math.ceil(frames / (audio.getframerate() * .025))
        levels = []
        for i in range(bins):
            count = frames * (i + 1) // bins - frames * i // bins
            samples = array("h", audio.readframes(count))
            if len(samples) != count:
                raise ValueError("Incomplete source recording")
            if sys.byteorder != "little":
                samples.byteswap()
            levels.append(math.sqrt(sum(v * v for v in samples) / count))
        peak = sorted(levels)[int(bins * .98)]
        return round(1000 * frames / audio.getframerate()), [round(100 * min(1, v / peak) ** .65) for v in levels]


def write_clips(source, tiers, directory):
    """Cut exact PCM excerpts, including clips too short for a media timer."""
    directory.mkdir(parents=True, exist_ok=True)
    bounds = {(p["start"], p["end"]) for tier in tiers.values() for p in tier}
    with wave.open(str(source)) as audio:
        rate = audio.getframerate()
        for start, end in sorted(bounds):
            first = round(start * rate / 1000)
            last = round(end * rate / 1000)
            audio.setpos(first)
            with wave.open(str(directory / f"{start}-{end}.wav"), "wb") as clip:
                clip.setparams(audio.getparams())
                clip.writeframes(audio.readframes(last - first))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("annotations", type=Path)
    parser.add_argument("wav", type=Path)
    args = parser.parse_args()
    duration, envelope = audio_envelope(args.wav)
    with ZipFile(args.annotations) as archive:
        timeline = SpeakerTimeline.from_archive(archive, MEETING, SPEAKERS)
        legal = ROOT / "public" / "AMI-LICENCE.txt"
        legal.write_bytes(archive.read("LICENCE.txt"))
    tiers = {n: timeline.overlaps(n) for n in (2, 3, 4)}
    assert all(0 <= p["start"] < p["end"] <= duration for tier in tiers.values() for p in tier)
    output = ROOT / "public" / "audio" / f"{MEETING}.m4a"
    output.parent.mkdir(parents=True, exist_ok=True)
    write_clips(args.wav, tiers, output.parent / "passages")
    subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-y", "-i", str(args.wav), "-vn",
                    "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", str(output)], check=True)
    destination = ROOT / "src" / "data" / "meeting.json"
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(json.dumps({"duration": duration, "waveform": envelope, "tiers": tiers},
                                      separators=(",", ":"), ensure_ascii=False) + "\n")
    print(f"{MEETING}: {duration / 1000:.2f}s; " + ", ".join(f"{n}+ speakers: {len(rows)}" for n, rows in tiers.items()))


if __name__ == "__main__":
    main()
