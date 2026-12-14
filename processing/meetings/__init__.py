"""AMI recordings, annotations, and meeting search."""
from pathlib import Path


def annotation_archive(ami_root: Path) -> Path:
    archive = ami_root / "annotations.zip"
    if ami_root.name == "ami" and not archive.is_file():
        return ami_root.parent / "annotations.zip"
    return archive
