-- Keep the original NISQA predictions, including unavailable measurements.
DROP VIEW searchable_noisiness;
DROP INDEX measurements_by_noise;
ALTER TABLE measurements DROP COLUMN noise_score;
CREATE INDEX measurements_by_noise ON measurements(raw_noisiness_mos, segment_id, version);

ALTER TABLE filter_presets RENAME TO old_filter_presets;
CREATE TABLE filter_presets (
    name TEXT PRIMARY KEY,
    max_noisiness_mos REAL NOT NULL CHECK(max_noisiness_mos BETWEEN 1 AND 5)
);
INSERT INTO filter_presets SELECT name, 5.0 - 4.0 * min_noise_score FROM old_filter_presets;
DROP TABLE old_filter_presets;

CREATE VIEW searchable_noisiness AS
    SELECT r.dataset, r.native_key, md.source_path, md.subset, m.segment_id,
           s.start_frame, s.end_frame, rev.sample_rate,
           CAST(round(1000.0 * s.start_frame / rev.sample_rate) AS INTEGER) AS start_ms,
           CAST(round(1000.0 * s.end_frame / rev.sample_rate) AS INTEGER) AS end_ms,
           m.raw_noisiness_mos AS noise_score, m.raw_noisiness_mos, m.version
    FROM measurements m
    JOIN active_windows a ON a.segment_id = m.segment_id AND a.version = m.version
    JOIN segments s ON s.id = m.segment_id
    JOIN audio_revisions rev ON rev.id = s.revision_id
    JOIN recordings r ON r.id = rev.recording_id
    JOIN recording_metadata md ON md.recording_id = r.id
    WHERE m.raw_noisiness_mos IS NOT NULL;
PRAGMA user_version = 10;
