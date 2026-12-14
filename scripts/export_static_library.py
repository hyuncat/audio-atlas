"""Build a static website from the active catalog and the Astro frontend."""
import argparse
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.parse_args()
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from process_dataset import DatasetProcessor
    from processing.storage.catalog import SQLiteCatalog
    from processing.storage.files import audio_metadata_path
    from processing.web.catalog import WebCatalog
    from processing.web.export import StaticLibrary

    paths = DatasetProcessor().paths
    library = StaticLibrary(WebCatalog(paths), paths["cache"] / "astro-pages", paths["site"])
    try:
        # Upgrade saved measurements before taking the exporter's read-only snapshot.
        if audio_metadata_path(paths["results"]).is_file():
            with closing(SQLiteCatalog(paths["database"])):
                pass
        files, recordings = library.build()
    except (OSError, sqlite3.Error, ValueError) as error:
        parser.error(str(error))
    print(f"Exported {recordings} recordings in {files} files to {library.output}")
