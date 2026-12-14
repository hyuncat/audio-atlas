"""Write complete reports, measurement exports and model files atomically."""
import sqlite3
from contextlib import closing, contextmanager
from pathlib import Path
from tempfile import NamedTemporaryFile


def audio_metadata_path(results: Path):
    """Adopt the existing SQLite database once, including any committed WAL pages."""
    path = results / "audio_metadata.sqlite"
    old = results / "audio-library.sqlite"
    if old.is_file() and not path.exists():
        with closing(sqlite3.connect(old.resolve().as_uri() + "?mode=rw", uri=True)) as db:
            # Refuse to move a live WAL database out from under another connection.
            if db.execute("PRAGMA journal_mode=DELETE").fetchone()[0] != "delete":
                raise RuntimeError(f"Close other connections to {old} before upgrading")
        old.rename(path)
    return path


@contextmanager
def atomic_output(path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    out = NamedTemporaryFile(dir=path.parent, delete=False)
    temp = Path(out.name)
    try:
        with out:
            yield out
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def write_atomic(path, data):
    with atomic_output(path) as out:
        out.write(data)
