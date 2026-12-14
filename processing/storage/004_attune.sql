-- These checkpoints combine librosa pitch, voicing, span and associated frame statistics.
DELETE FROM clip_acoustics WHERE version = 'pyin-8k-64ms-20ms-rms-v1';
DROP VIEW searchable_acoustics;
CREATE VIEW searchable_acoustics AS
    SELECT * FROM clip_acoustics WHERE version = 'attune-16k-50ms-20ms-rms-v1';
PRAGMA user_version = 4;
