"""Write only selected source frames, with lossless AMI playback and waveform tiles."""
import hashlib
import json
import shutil
from pathlib import Path

import numpy as np
import soundfile as sf

from processing.web.catalog import RecordingAsset


class MediaExporter:
    segment_seconds = 10
    tile_seconds = 30

    def __init__(self, directory: Path):
        self.media = directory / "media"
        self.waveforms = directory / "waveform"
        self.media.mkdir()
        self.waveforms.mkdir()

    def write(self, asset: RecordingAsset):
        with asset.path.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != asset.digest:
                raise ValueError(f"Audio changed since import: {asset.path}")
            stream.seek(0)
            if asset.dataset != "ami" and asset.frames == asset.selected_frames:
                with (self.media / asset.key).open("wb") as output:
                    shutil.copyfileobj(stream, output)
                return
            with sf.SoundFile(stream) as audio:
                if (audio.frames, audio.samplerate) != (asset.frames, asset.rate):
                    raise ValueError(f"Audio header disagrees with catalog for {asset.recording}")
                if asset.dataset == "ami":
                    self.write_meeting(asset, audio)
                else:
                    # The final recording may be cut short by the duration budget.
                    samples = audio.read(asset.selected_frames, dtype="float64")
                    if len(samples) != asset.selected_frames:
                        raise ValueError(f"Truncated audio for {asset.recording}")
                    sf.write(self.media / asset.key, samples, asset.rate, subtype=audio.subtype)

    def write_meeting(self, asset, audio):
        if audio.channels != 1 or audio.subtype != "PCM_16":
            raise ValueError(f"Expected mono 16-bit PCM for {asset.recording}")
        segments = self.media / asset.key
        tiles = self.waveforms / asset.key
        segments.mkdir()
        tiles.mkdir()
        tile_size = asset.rate * self.tile_seconds
        segment_size = asset.rate * self.segment_seconds
        manifest = []
        for first in range(0, asset.selected_frames, tile_size):
            size = min(tile_size, asset.selected_frames - first)
            samples = audio.read(size, dtype="int16")
            if len(samples) != size:
                raise ValueError(f"Truncated meeting {asset.recording}")
            levels = self.waveform(samples, asset.rate)
            (tiles / f"{first // tile_size}.json").write_text(json.dumps(levels, separators=(",", ":")))
            for offset in range(0, size, segment_size):
                part = samples[offset:offset + segment_size]
                name = f"{len(manifest)}.wav"
                sf.write(segments / name, part, asset.rate, subtype="PCM_16")
                start = first + offset
                manifest.append({"file": name, "start": asset.milliseconds(start),
                                 "end": asset.milliseconds(start + len(part))})
        (segments / "segments.json").write_text(json.dumps(manifest, separators=(",", ":")))

    @staticmethod
    def waveform(samples, rate):
        # Use the local player's 25 ms RMS bins, including the final partial bin.
        width = max(1, round(rate * 0.025))
        starts = np.arange(0, len(samples), width)
        energy = np.add.reduceat(samples.astype(float) ** 2, starts)
        rms = np.sqrt(energy / np.minimum(width, len(samples) - starts))
        return np.floor(100 * np.minimum(1, (rms / 8192) ** 0.65) + 0.5).astype(int).tolist()
