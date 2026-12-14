CREATE TABLE datasets (
    dataset TEXT PRIMARY KEY,
    source_url TEXT NOT NULL
);
INSERT INTO datasets VALUES
    ('ami', 'https://groups.inf.ed.ac.uk/ami/corpus/'),
    ('librispeech', 'https://www.openslr.org/12/');

CREATE TABLE recordings (
    id INTEGER PRIMARY KEY,
    dataset TEXT NOT NULL REFERENCES datasets,
    native_key TEXT NOT NULL,
    UNIQUE(dataset, native_key)
);
CREATE TABLE audio_revisions (
    id INTEGER PRIMARY KEY,
    recording_id INTEGER NOT NULL REFERENCES recordings,
    sha256 TEXT NOT NULL,
    sample_rate INTEGER NOT NULL CHECK(sample_rate > 0),
    frames INTEGER NOT NULL CHECK(frames > 0),
    channels INTEGER NOT NULL CHECK(channels > 0),
    UNIQUE(recording_id, sha256)
);
CREATE TABLE feature_versions (
    version TEXT PRIMARY KEY,
    feature TEXT NOT NULL
);
CREATE TABLE segments (
    id INTEGER PRIMARY KEY,
    revision_id INTEGER NOT NULL REFERENCES audio_revisions,
    start_frame INTEGER NOT NULL CHECK(start_frame >= 0),
    end_frame INTEGER NOT NULL CHECK(end_frame > start_frame),
    UNIQUE(revision_id, start_frame, end_frame)
);
-- A committed measurement, including a known unavailable result, is a checkpoint.
CREATE TABLE measurements (
    segment_id INTEGER NOT NULL REFERENCES segments,
    version TEXT NOT NULL REFERENCES feature_versions,
    raw_noisiness_mos REAL,
    unavailable_reason TEXT,
    noise_score REAL GENERATED ALWAYS AS
        ((5.0 - min(5.0, max(1.0, raw_noisiness_mos))) / 4.0) STORED,
    CHECK ((raw_noisiness_mos IS NULL) = (unavailable_reason IS NOT NULL)),
    PRIMARY KEY(segment_id, version)
);
CREATE INDEX measurements_by_noise ON measurements(noise_score DESC, segment_id, version);

-- Replace the active selection only once every selected window is complete.
CREATE TABLE active_windows (
    segment_id INTEGER PRIMARY KEY,
    version TEXT NOT NULL,
    FOREIGN KEY(segment_id, version) REFERENCES measurements(segment_id, version)
);
CREATE TABLE recording_metadata (
    recording_id INTEGER PRIMARY KEY REFERENCES recordings,
    source_path TEXT NOT NULL,
    subset TEXT NOT NULL,
    transcript TEXT,
    recording_condition TEXT,
    human_noisiness_mos REAL  -- original file-level NISQA rating
);
CREATE TABLE filter_presets (
    name TEXT PRIMARY KEY,
    min_noise_score REAL NOT NULL CHECK(min_noise_score BETWEEN 0 AND 1)
);
INSERT INTO filter_presets VALUES ('noisy', 0.5);
CREATE VIEW searchable_noisiness AS
    SELECT r.dataset, r.native_key, md.source_path, md.subset, m.segment_id,
           s.start_frame, s.end_frame, rev.sample_rate,
           CAST(round(1000.0 * s.start_frame / rev.sample_rate) AS INTEGER) AS start_ms,
           CAST(round(1000.0 * s.end_frame / rev.sample_rate) AS INTEGER) AS end_ms,
           m.noise_score, m.raw_noisiness_mos, m.version
    FROM measurements m
    JOIN active_windows a ON a.segment_id = m.segment_id AND a.version = m.version
    JOIN segments s ON s.id = m.segment_id
    JOIN audio_revisions rev ON rev.id = s.revision_id
    JOIN recordings r ON r.id = rev.recording_id
    JOIN recording_metadata md ON md.recording_id = r.id
    WHERE m.noise_score IS NOT NULL;
PRAGMA user_version = 1;
