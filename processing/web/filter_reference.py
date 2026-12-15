"""Summarize stored AMI and LibriSpeech measurements for search cutoffs and sliders."""
import json
import math
import sqlite3
from collections import defaultdict
from contextlib import closing
from pathlib import Path
from statistics import fmean, pstdev

from processing.meetings.mix import percentile


COLUMNS = {
    "level": "volume_dbfs", "pitch": "pitch_hz", "pitchRange": "pitch_range_hz",
    "levelRange": "volume_range_db", "rate": "speaking_rate_wpm", "snr": "snr_db",
    "qualityMos": "quality_mos", "rawMos": "noisiness_mos", "discontinuityMos": "discontinuity_mos",
    "colorationMos": "coloration_mos", "loudnessMos": "loudness_mos", "speakers": "speakers",
}


def summarize(sample, other_bounds=()):
    # Keep searchable extents, but don't count nested clauses and their parent turns
    # twice in the baseline used for percentiles and relative search cutoffs.
    sample = [v for v in sample if v is not None and math.isfinite(v)]
    extra = [v for v in other_bounds if v is not None and math.isfinite(v)]
    if not sample:
        sample = extra
    if not sample:
        return dict(count=0, min=None, max=None, p01=None, p99=None, mean=None, sd=None, low=None, high=None)
    mean, sd = fmean(sample), pstdev(sample)
    bounds = sample + extra
    ordered = sorted(sample)
    return dict(count=len(sample), min=min(bounds), max=max(bounds),
                p01=percentile(ordered, .01), p99=percentile(ordered, .99), mean=mean, sd=sd,
                low=round(mean - sd, 2), high=round(mean + sd, 2))


def filter_reference(assets: Path):
    values = defaultdict(list)
    extent = defaultdict(list)
    by_scope = defaultdict(lambda: defaultdict(list))
    annotated = defaultdict(set)
    meetings = json.loads((assets / "meetings.json").read_text())["meetings"]
    for meeting in meetings:
        for unit in meeting["units"]:
            section = unit["section"]
            metrics = unit.get("metrics", {})
            seconds = (unit["end_ms"] - unit["start_ms"]) / 1000
            if section in ("excerpt", "clause"):
                for field in COLUMNS:
                    extent[field].append(metrics.get(field))
                extent["duration"].append(seconds)
                if section == "excerpt":
                    values["duration"].append(seconds)
                    for field in ("rate", "speakers"):
                        if metrics.get(field) is not None:
                            values[field].append(metrics[field])
                            annotated[field].add(meeting["meeting"]["id"])
            elif section in ("conversation", "meeting", "laughter", "overlap"):
                if section != "laughter" or (metrics.get("event_ms") or 0) > 0:
                    by_scope[section]["duration"].append(seconds)
                if section in ("conversation", "meeting"):
                    for field in ("gap", "speakers"):
                        by_scope[section][field].append(metrics.get(field))

    uri = (assets / "audio_metadata.sqlite").resolve().as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True)) as db:
        available = {row[1] for row in db.execute("PRAGMA table_info(clips)")}
        selected = []
        for field, column in COLUMNS.items():
            if column in available:
                selected.append(column)
            elif field in available:
                selected.append(field)
            elif field == "rawMos" and "noise_score" in available:
                selected.append("5 - 4 * noise_score")
            else:
                selected.append("NULL")
        recording_id = "source_id" if "source_id" in available else "recording"
        rows = db.execute(f"SELECT dataset, {recording_id}, (end_ms-start_ms)/1000.0, {', '.join(selected)} "
                          "FROM clips WHERE dataset IN ('ami','librispeech')")
        for dataset, recording, seconds, *measurements in rows:
            values["duration"].append(seconds)
            for field, value in zip(COLUMNS, measurements):
                if dataset == "ami" and recording in annotated.get(field, ()):
                    extent[field].append(value)
                else:
                    values[field].append(value)

    metrics = {field: summarize(values[field], extent[field]) for field in (*COLUMNS, "duration")}
    scopes = {scope: {field: summarize(by_scope[scope][field]) for field in fields}
              for scope, fields in {"conversation": ("duration", "gap", "speakers"),
                                    "meeting": ("duration", "gap", "speakers"),
                                    "overlap": ("duration",), "laughter": ("duration",)}.items()}
    metrics["gap"] = summarize(by_scope["conversation"]["gap"] + by_scope["meeting"]["gap"])
    return {"metrics": metrics, "scopes": scopes}


if __name__ == "__main__":
    root = Path(__file__).resolve().parents[2]
    reference = filter_reference(root / "library-assets")
    (root / "src/data/feature-reference.json").write_text(json.dumps(reference, indent=2) + "\n")
