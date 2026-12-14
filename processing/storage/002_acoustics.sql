CREATE TABLE clip_acoustics (
    segment_id INTEGER NOT NULL REFERENCES segments,
    version TEXT NOT NULL,
    level REAL, level_range REAL, pitch REAL, pitch_range REAL, snr REAL, voiced_span_ms INTEGER,
    PRIMARY KEY (segment_id, version)
);
CREATE VIEW searchable_acoustics AS
    SELECT * FROM clip_acoustics WHERE version='pyin-8k-64ms-20ms-rms-v1';
PRAGMA user_version = 2;
