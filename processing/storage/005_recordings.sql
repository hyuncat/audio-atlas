CREATE TABLE recording_profiles (
    revision_id INTEGER NOT NULL REFERENCES audio_revisions(id),
    version TEXT NOT NULL,
    profile BLOB NOT NULL,
    PRIMARY KEY (revision_id, version)
);
DROP VIEW searchable_acoustics;
CREATE VIEW searchable_acoustics AS
    SELECT * FROM clip_acoustics WHERE version = 'attune-native-hmm-50ms-20ms-v1';
PRAGMA user_version = 5;
