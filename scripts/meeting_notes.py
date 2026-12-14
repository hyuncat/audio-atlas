"""Command-line entry point for processing.meetings.notes."""
import json
import sys
from pathlib import Path

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from process_dataset import DatasetProcessor
    from processing.meetings.notes import MeetingNotes

    try:
        options = json.loads(sys.argv[4]) if len(sys.argv) > 4 else {}
        paths = DatasetProcessor().paths
        notes = MeetingNotes(paths["database"], ami_root=paths["ami"], cache_dir=paths["cache"])
        result = notes.read(sys.argv[1], sys.argv[2], sys.argv[3] or None, **options)
    except (ValueError, KeyError, TypeError) as error:
        result = {"error": str(error)}
    print(json.dumps(result))
