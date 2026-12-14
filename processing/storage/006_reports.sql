CREATE TABLE recording_summaries (
    revision_id INTEGER PRIMARY KEY REFERENCES audio_revisions,
    summary TEXT NOT NULL CHECK(json_valid(summary)),
    meeting_report BLOB
);
CREATE TABLE imported_label_caches (sha256 TEXT PRIMARY KEY);
CREATE TABLE semantic_labels (
    model TEXT NOT NULL, model_digest TEXT NOT NULL, prompt_hash TEXT NOT NULL,
    text_hash TEXT NOT NULL, label TEXT NOT NULL, action TEXT NOT NULL,
    PRIMARY KEY(model, model_digest, prompt_hash, text_hash)
);
CREATE TABLE verification_results (
    verifier TEXT NOT NULL, text_hash TEXT NOT NULL, action TEXT NOT NULL,
    supported INTEGER NOT NULL CHECK(supported IN (0,1)),
    PRIMARY KEY(verifier, text_hash, action)
);
CREATE TABLE topic_annotations (
    revision_id INTEGER NOT NULL REFERENCES audio_revisions,
    passage_id TEXT NOT NULL, transcript TEXT, topic TEXT, label TEXT, action TEXT,
    labeler TEXT, verifier TEXT NOT NULL,
    PRIMARY KEY(revision_id, passage_id)
);
CREATE TABLE active_embeddings (
    dataset TEXT PRIMARY KEY REFERENCES datasets, generation TEXT NOT NULL
);
CREATE VIEW active_recording_summaries AS
SELECT r.dataset, r.native_key, v.sha256, rs.revision_id,
       json_extract(summary, '$.duration_ms') AS duration_ms,
       json_extract(summary, '$.level_dbfs') AS level_dbfs,
       json_extract(summary, '$.pitch_hz') AS pitch_hz,
       json_extract(summary, '$.snr_db') AS snr_db,
       json_extract(summary, '$.integrated_lufs') AS integrated_lufs,
       json_extract(summary, '$.speech_ms') AS speech_ms,
       json_extract(summary, '$.speaking_rate_wpm') AS speaking_rate_wpm,
       json_extract(summary, '$.speaker_count') AS speaker_count, summary
FROM recording_summaries rs JOIN audio_revisions v ON v.id=rs.revision_id
JOIN recordings r ON r.id=v.recording_id
WHERE EXISTS (SELECT 1 FROM segments s JOIN active_windows w ON w.segment_id=s.id WHERE s.revision_id=v.id);
PRAGMA user_version = 6;
