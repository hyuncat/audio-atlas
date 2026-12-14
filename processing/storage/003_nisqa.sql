-- Existing noise-only rows remain readable while new checkpoints are built.
ALTER TABLE measurements ADD COLUMN raw_quality_mos REAL;
ALTER TABLE measurements ADD COLUMN raw_discontinuity_mos REAL;
ALTER TABLE measurements ADD COLUMN raw_coloration_mos REAL;
ALTER TABLE measurements ADD COLUMN raw_loudness_mos REAL;

-- Listener ratings describe the source file, even when only a portion is selected.
ALTER TABLE recording_metadata ADD COLUMN human_quality_mos REAL;
ALTER TABLE recording_metadata ADD COLUMN human_discontinuity_mos REAL;
ALTER TABLE recording_metadata ADD COLUMN human_coloration_mos REAL;
ALTER TABLE recording_metadata ADD COLUMN human_loudness_mos REAL;
PRAGMA user_version = 3;
