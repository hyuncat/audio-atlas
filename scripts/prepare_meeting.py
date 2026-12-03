"""Build the ES2002a search index and browser audio from the official AMI release."""
import argparse
import json
import math
import subprocess
import sys
import wave
from array import array
from collections import Counter, defaultdict
from pathlib import Path
from xml.etree import ElementTree
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
MEETING = "ES2002a"
SPEAKERS = "ABCD"


def read_annotations(archive):
    words = {}
    changes = defaultdict(Counter)
    for speaker in SPEAKERS:
        root = ElementTree.fromstring(archive.read(f"words/{MEETING}.{speaker}.words.xml"))
        track = []
        for item in root.findall("w"):
            if item.get("punc") or not item.text or "starttime" not in item.attrib or "endtime" not in item.attrib:
                continue
            start, end = (round(float(item.attrib[field]) * 1000) for field in ("starttime", "endtime"))
            if end <= start:
                continue
            track.append((start, end, item.text))
            changes[start][speaker] += 1
            changes[end][speaker] -= 1
        words[speaker] = sorted(track)
    return words, changes


def overlap_regions(changes, minimum):
    """Merge adjacent qualifying intervals; gaps of any length end a match."""
    active = Counter()
    regions = []
    times = sorted(changes)
    for start, end in zip(times, times[1:]):
        active.update(changes[start])
        speaking = {speaker for speaker, count in active.items() if count > 0}
        if len(speaking) < minimum:
            continue
        if regions and regions[-1][1] == start:
            regions[-1][1] = end
            regions[-1][2].update(speaking)
        else:
            regions.append([start, end, speaking])
    return regions


def passages(words, changes, minimum):
    result = []
    for start, end, speakers in overlap_regions(changes, minimum):
        excerpts = []
        for speaker in sorted(speakers):
            track = words[speaker]
            spoken = [i for i, (s, e, _) in enumerate(track) if s < end and e > start]
            first, last = spoken[0], spoken[-1]
            # Two words of context per side, without crossing a long silence.
            left, right = first, last
            while left > max(0, first - 2) and track[left][0] - track[left - 1][1] < 650:
                left -= 1
            while right < min(len(track) - 1, last + 2) and track[right + 1][0] - track[right][1] < 650:
                right += 1
            phrase = lambda a, b: " ".join(word for _, _, word in track[a:b])
            excerpts.append({"speaker": speaker, "before": phrase(left, first), "during": phrase(first, last + 1),
                             "after": phrase(last + 1, right + 1)})
        result.append({"start": start, "end": end, "voices": excerpts})
    return result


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
        words, changes = read_annotations(archive)
        legal = ROOT / "public" / "AMI-LICENCE.txt"
        legal.write_bytes(archive.read("LICENCE.txt"))
    tiers = {n: passages(words, changes, n) for n in (2, 3, 4)}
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
