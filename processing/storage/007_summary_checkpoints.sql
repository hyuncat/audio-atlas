-- Preserve the last published summary while a new transcript or annotation set is processed.
CREATE TABLE summary_checkpoints (
    revision_id INTEGER NOT NULL REFERENCES audio_revisions,
    version TEXT NOT NULL,
    summary TEXT NOT NULL CHECK(json_valid(summary)),
    meeting_report BLOB,
    topics TEXT NOT NULL CHECK(json_valid(topics)),
    PRIMARY KEY (revision_id, version)
);
CREATE TABLE published_summaries (
    revision_id INTEGER PRIMARY KEY,
    version TEXT NOT NULL,
    FOREIGN KEY (revision_id, version) REFERENCES summary_checkpoints
);
INSERT INTO summary_checkpoints SELECT revision_id, 'legacy', summary, meeting_report, '[]' FROM recording_summaries;
INSERT INTO published_summaries SELECT revision_id, 'legacy' FROM recording_summaries;
DROP TABLE recording_summaries;
CREATE VIEW recording_summaries AS
    SELECT c.revision_id, json_set(c.summary, '$.topics', (
        SELECT json_group_array(json_object('passage_id', passage_id, 'topic', topic,
                                            'label', label, 'action', action))
        FROM topic_annotations a WHERE a.revision_id=c.revision_id
        AND (topic IS NOT NULL OR label IS NOT NULL OR action IS NOT NULL)
    )) AS summary, c.meeting_report
    FROM published_summaries JOIN summary_checkpoints c USING (revision_id, version);
PRAGMA user_version = 7;
