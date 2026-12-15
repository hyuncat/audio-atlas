"""Build a self-contained site from an already measured catalog and an Astro build."""
import shutil
import sqlite3
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

from processing.meetings import annotation_archive
from processing.storage.embeddings import browser_snapshot
from processing.web.catalog import WebCatalog
from processing.web.media import MediaExporter
from processing.web.meetings import MeetingExporter


class StaticLibrary:
    max_files = 20_000
    max_bytes = 25 * 1024 * 1024

    def __init__(self, catalog: WebCatalog, frontend: Path, output: Path):
        self.catalog = catalog
        self.frontend = frontend
        self.output = output

    def build(self):
        if 'data-static-library="1"' not in (self.frontend / "index.html").read_text():
            raise ValueError("Build the static frontend with npm run build:static first")
        if self.output.is_symlink() or (self.output.exists() and
                not any((self.output / "library-assets" / file).is_file()
                        for file in ("audio_metadata.sqlite", "catalog.sqlite"))):
            raise ValueError(f"Expected a dedicated static export directory: {self.output}")
        self.output.parent.mkdir(parents=True, exist_ok=True)
        with TemporaryDirectory(dir=self.output.parent) as scratch:
            site = Path(scratch) / "site"
            # The legacy ES2002a demo has independent audio unrelated to the active selection.
            shutil.copytree(self.frontend, site, symlinks=True,
                            ignore=shutil.ignore_patterns("audio", "library-assets"))
            assets = site / "library-assets"
            assets.mkdir()
            recordings = self.write_indexes(assets)
            media = MediaExporter(assets)
            written = {}
            for asset in recordings:
                shape = (asset.dataset == "ami", asset.rate, asset.selected_frames)
                if asset.key in written:
                    if written[asset.key] != shape:
                        raise ValueError(f"Conflicting selections for {asset.recording}")
                    continue
                media.write(asset)
                written[asset.key] = shape
            count = self.validate(site)
            self.publish(site, Path(scratch) / "previous")
            return count, len(recordings)

    def write_indexes(self, assets):
        with self.catalog.open() as source, closing(sqlite3.connect(assets / "audio_metadata.sqlite")) as web:
            recordings = self.catalog.populate(source, web, publishing=True)
            if not recordings:
                raise ValueError("No active recordings to export. Run python process_dataset.py first.")
            cutoff = web.execute("SELECT noisy_max_mos FROM settings").fetchone()[0]
            meetings = MeetingExporter(source, annotation_archive(self.catalog.paths["ami"]))
            meetings.write(assets / "meetings.json", recordings, cutoff)
            with closing(sqlite3.connect(assets / "embeddings.sqlite")) as target:
                browser_snapshot(source, self.catalog.paths["database"].with_name("embeddings.sqlite"), target)
        return recordings

    @classmethod
    def validate(cls, site):
        count = 0
        for path in site.rglob("*"):
            if path.is_symlink():
                raise ValueError(f"Unexpected link in export: {path.relative_to(site)}")
            if path.is_file():
                count += 1
                if path.stat().st_size > cls.max_bytes:
                    raise ValueError(f"Asset exceeds 25 MiB: {path.relative_to(site)}")
        if count > cls.max_files:
            raise ValueError(f"{count} assets exceed the {cls.max_files} file limit")
        return count

    def publish(self, site, previous):
        if self.output.exists():
            self.output.rename(previous)
        try:
            site.rename(self.output)
        except OSError:
            if previous.exists():
                previous.rename(self.output)
            raise
