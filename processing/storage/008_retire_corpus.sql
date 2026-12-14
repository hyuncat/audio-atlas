-- Retire the audio source only. Feature versions named 'nisqa' score both remaining corpora.
CREATE TEMP TABLE retired_revisions AS
    SELECT v.id FROM audio_revisions v JOIN recordings r ON r.id = v.recording_id
    WHERE r.dataset = 'nisqa';
CREATE TEMP TABLE retired_segments AS
    SELECT id FROM segments WHERE revision_id IN (SELECT id FROM retired_revisions);

DELETE FROM active_windows WHERE segment_id IN (SELECT id FROM retired_segments);
DELETE FROM measurements WHERE segment_id IN (SELECT id FROM retired_segments);
DELETE FROM clip_acoustics WHERE segment_id IN (SELECT id FROM retired_segments);
DELETE FROM segments WHERE id IN (SELECT id FROM retired_segments);
DELETE FROM published_summaries WHERE revision_id IN (SELECT id FROM retired_revisions);
DELETE FROM summary_checkpoints WHERE revision_id IN (SELECT id FROM retired_revisions);
DELETE FROM recording_profiles WHERE revision_id IN (SELECT id FROM retired_revisions);
DELETE FROM topic_annotations WHERE revision_id IN (SELECT id FROM retired_revisions);
DELETE FROM audio_revisions WHERE id IN (SELECT id FROM retired_revisions);
DELETE FROM recording_metadata WHERE recording_id IN (SELECT id FROM recordings WHERE dataset = 'nisqa');
DELETE FROM recordings WHERE dataset = 'nisqa';
DELETE FROM active_embeddings WHERE dataset = 'nisqa';
DELETE FROM datasets WHERE dataset = 'nisqa';
DROP TABLE retired_segments;
DROP TABLE retired_revisions;

ALTER TABLE recording_metadata DROP COLUMN recording_condition;
ALTER TABLE recording_metadata DROP COLUMN human_noisiness_mos;
ALTER TABLE recording_metadata DROP COLUMN human_quality_mos;
ALTER TABLE recording_metadata DROP COLUMN human_discontinuity_mos;
ALTER TABLE recording_metadata DROP COLUMN human_coloration_mos;
ALTER TABLE recording_metadata DROP COLUMN human_loudness_mos;
PRAGMA user_version = 8;
