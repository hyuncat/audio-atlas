-- The catalog converts cached frequency samples inside this same transaction.
DROP VIEW searchable_acoustics;
ALTER TABLE clip_acoustics RENAME COLUMN level TO volume_dbfs;
ALTER TABLE clip_acoustics RENAME COLUMN level_range TO volume_range_db;
ALTER TABLE clip_acoustics RENAME COLUMN pitch TO pitch_hz;
ALTER TABLE clip_acoustics RENAME COLUMN pitch_range TO pitch_range_hz;
ALTER TABLE clip_acoustics RENAME COLUMN snr TO snr_db;
-- A semitone ratio alone cannot determine an absolute range in Hz.
UPDATE clip_acoustics SET pitch_range_hz = NULL;
CREATE VIEW searchable_acoustics AS
    SELECT * FROM clip_acoustics WHERE version = 'attune-native-hmm-50ms-20ms-hz-v2';

DROP VIEW active_recording_summaries;
CREATE VIEW active_recording_summaries AS
SELECT r.dataset, r.native_key, v.sha256, rs.revision_id,
       json_extract(summary, '$.duration_ms') AS duration_ms,
       json_extract(summary, '$.volume_dbfs') AS volume_dbfs,
       json_extract(summary, '$.volume_range_db') AS volume_range_db,
       json_extract(summary, '$.pitch_hz') AS pitch_hz,
       json_extract(summary, '$.pitch_range_hz') AS pitch_range_hz,
       json_extract(summary, '$.snr_db') AS snr_db,
       json_extract(summary, '$.integrated_lufs') AS integrated_lufs,
       json_extract(summary, '$.speech_ms') AS speech_ms,
       json_extract(summary, '$.speaking_rate_wpm') AS speaking_rate_wpm,
       json_extract(summary, '$.speaker_count') AS speaker_count, summary
FROM recording_summaries rs JOIN audio_revisions v ON v.id=rs.revision_id
JOIN recordings r ON r.id=v.recording_id
WHERE EXISTS (SELECT 1 FROM segments s JOIN active_windows w ON w.segment_id=s.id WHERE s.revision_id=v.id);
PRAGMA user_version = 9;
