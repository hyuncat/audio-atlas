"""Command-line entry point for processing.web.catalog."""
import json
import sys
from pathlib import Path

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from process_dataset import DatasetProcessor
    from processing.web.catalog import WebCatalog

    catalog = WebCatalog(DatasetProcessor().paths)
    if sys.argv[1:] == ["--embeddings"]:
        import sqlite3
        from contextlib import closing
        from processing.storage.embeddings import browser_snapshot
        with catalog.open() as source, closing(sqlite3.connect(":memory:")) as target:
            browser_snapshot(source, catalog.paths["results"] / "embeddings.sqlite", target)
            sys.stdout.buffer.write(target.serialize())
        sys.exit(0)
    print(json.dumps(catalog.snapshot(), separators=(",", ":")))
