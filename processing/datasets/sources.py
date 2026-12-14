"""Map corpus-specific metadata to a common recording identity."""
from abc import ABC, abstractmethod
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class SourceRecording:
    key: str
    path: Path
    subset: str = ""
    transcript: str | None = None


class DatasetAdapter(ABC):
    key: str

    def __init__(self, root: Path):
        self.root = root

    @abstractmethod
    def recordings(self) -> Iterator[SourceRecording]: ...


class AmiDataset(DatasetAdapter):
    key = "ami"

    def recordings(self):
        suffix = ".Mix-Headset.wav"
        for path in sorted(self.root.rglob(f"*{suffix}")):
            yield SourceRecording(path.name.removesuffix(suffix), path)


class LibriSpeechDataset(DatasetAdapter):
    key = "librispeech"

    def recordings(self):
        for index in sorted(self.root.rglob("*.trans.txt")):
            for line in index.read_text(encoding="utf-8").splitlines():
                if line.strip():
                    utterance, text = line.split(maxsplit=1)
                    yield SourceRecording(utterance, index.with_name(utterance + ".flac"),
                                          index.parents[2].name, transcript=text)


DATASETS = {reader.key: reader for reader in (AmiDataset, LibriSpeechDataset)}


def media_path(paths: dict[str, Path], dataset: str, local_path: str | Path) -> Path:
    if dataset not in DATASETS:
        raise ValueError(f"Unknown audio dataset: {dataset}")
    root = paths[dataset].resolve()
    path = Path(local_path).resolve()
    # Catalogs built before the folder rename keep their old absolute paths
    # until a successful import. Only translate the known previous layouts.
    if dataset == "ami" and root.name == "ami" and path.parent == root.parent:
        path = (root / path.name).resolve()
    elif dataset == "librispeech" and root.parent.name == "librispeech":
        previous = root.parent.parent / "LibriSpeech" / root.name
        if path.is_relative_to(previous):
            path = (root / path.relative_to(previous)).resolve()
    if path.suffix.lower() not in (".wav", ".flac") or not path.is_relative_to(root):
        raise ValueError("Unexpected media path in local catalog")
    return path
