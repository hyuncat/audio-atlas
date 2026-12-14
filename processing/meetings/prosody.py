"""Summarize the shared recording curves for annotated intervals."""
import numpy as np


def summarize(curves, eligible):
    dbfs, hz, confidence = (curve[eligible] for curve in curves)
    voiced = hz[np.isfinite(hz)]
    summary = {"eligible_frames": len(hz), "voiced_frames": len(voiced),
               "median_dbfs": None, "volume_variation_db": None, "mean_voicing_confidence": None,
               "median_f0_hz": None, "pitch_range_hz": None, "pitch_iqr_hz": None}
    if len(dbfs) >= 10:
        summary.update(median_dbfs=round(float(np.median(dbfs)), 2),
                       volume_variation_db=round(float(np.ptp(np.percentile(dbfs, [10, 90]))), 2),
                       mean_voicing_confidence=round(float(confidence.mean()), 3))
    if len(voiced) >= 10:
        p10, p25, p50, p75, p90 = np.percentile(voiced, [10, 25, 50, 75, 90])
        summary.update(median_f0_hz=round(float(p50), 2),
                       pitch_range_hz=round(float(p90 - p10), 2),
                       pitch_iqr_hz=round(float(p75 - p25), 2))
    return summary


def upgrade_ranges(report, frequencies=None):
    """Recover absolute ranges from the saved solo-speaker frames of older reports."""
    frames = report.get("frames") or {}
    labels = np.asarray(frames.get("solo_speaker", []), dtype=object)
    if frequencies is None or len(frequencies) != len(labels):
        frequencies = np.asarray(frames.get("f0_hz", []), dtype=float)
    hop, size = frames.get("hop_ms", 20), frames.get("duration_ms", 50)

    def update(stats, speaker, start=0, end=None):
        if not stats or "pitch_range_semitones" not in stats:
            return
        del stats["pitch_range_semitones"]
        stats.pop("pitch_iqr_semitones", None)
        stats.update(pitch_range_hz=None, pitch_iqr_hz=None)
        if len(frequencies) != len(labels):
            return
        interval = slice((start + hop - 1) // hop, max(0, (end - size) // hop + 1) if end is not None else None)
        hz = frequencies[interval]
        valid = hz[(labels[interval] == speaker) & np.isfinite(hz)]
        if len(valid) >= 10:
            p10, p25, p75, p90 = np.percentile(valid, [10, 25, 75, 90])
            stats.update(pitch_range_hz=round(float(p90 - p10), 2), pitch_iqr_hz=round(float(p75 - p25), 2))

    for row in report.get("records", []):
        if row.get("scope") == "excerpt":
            update(row.get("prosody"), row["speaker_ids"][0], row["start_ms"], row["end_ms"])
    for speaker, data in report.get("speakers", {}).items():
        update(data.get("prosody"), speaker)
