-- The tables for errors and logs. The intake runs this file at every start
-- (schema.ts), so each statement must be safe to run again: a later release
-- adds a column with ALTER TABLE ... ADD COLUMN IF NOT EXISTS. A semicolon
-- only ever ends a statement, comments aside.

CREATE DATABASE IF NOT EXISTS errors;

-- One row per error or message event, written by intake.
CREATE TABLE IF NOT EXISTS errors.events
(
    app_num UInt32,
    event_id UUID,
    group_hash UInt64,
    ts DateTime64(3, 'UTC') CODEC(Delta, ZSTD(1)),
    received DateTime64(3, 'UTC') CODEC(Delta, ZSTD(1)),
    -- Set by ClickHouse as it writes the row (intake leaves it out); the
    -- app's pull follows it, so a batch intake had to retry is still read.
    inserted DateTime64(3, 'UTC') DEFAULT now64(3) CODEC(Delta, ZSTD(1)),
    level LowCardinality(String),
    type LowCardinality(String),
    platform LowCardinality(String),
    environment LowCardinality(String),
    release LowCardinality(String),
    title String CODEC(ZSTD(3)),
    culprit String CODEC(ZSTD(3)),
    message String CODEC(ZSTD(3)),
    exception_type LowCardinality(String),
    handled UInt8,
    user_key String CODEC(ZSTD(1)),
    tags Map(LowCardinality(String), String) CODEC(ZSTD(1)),
    sdk_name LowCardinality(String),
    sdk_version LowCardinality(String),
    retention_days UInt16,
    body String CODEC(ZSTD(3)),
    -- An error's trace, so a log line finds the errors of its trace and an
    -- issue the logs of its event's.
    trace_id String DEFAULT '' CODEC(ZSTD(1)),
    -- An app's own level and category, taken out of tags as the row is
    -- written (intake leaves them out): dashboards group by them on every
    -- read, and reading these two columns is far less than every tag.
    own_level LowCardinality(String) MATERIALIZED tags['statoss.level'],
    own_category LowCardinality(String) MATERIALIZED tags['statoss.category'],
    INDEX event_id_idx event_id TYPE bloom_filter(0.01) GRANULARITY 4,
    INDEX received_idx received TYPE minmax GRANULARITY 1,
    INDEX inserted_idx inserted TYPE minmax GRANULARITY 1,
    INDEX trace_idx trace_id TYPE bloom_filter(0.01) GRANULARITY 4
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(ts)
ORDER BY (app_num, group_hash, ts)
TTL toDateTime(ts) + toIntervalDay(retention_days)
-- Intake sends each batch with a token, the same on every try, so a batch
-- whose answer was lost is kept once. The four tables intake writes events,
-- feedback, check-ins and outcomes to have the window, as the log tables do.
SETTINGS non_replicated_deduplication_window = 1000;

-- For a table made before it had them.
ALTER TABLE errors.events ADD COLUMN IF NOT EXISTS own_level LowCardinality(String) MATERIALIZED tags['statoss.level'] AFTER trace_id;
ALTER TABLE errors.events ADD COLUMN IF NOT EXISTS own_category LowCardinality(String) MATERIALIZED tags['statoss.category'] AFTER own_level;

-- User feedback, from feedback events and old-style user reports.
CREATE TABLE IF NOT EXISTS errors.feedback
(
    app_num UInt32,
    feedback_id UUID,
    event_id String,
    ts DateTime64(3, 'UTC'),
    name String,
    email String,
    message String CODEC(ZSTD(3)),
    url String,
    environment LowCardinality(String),
    release LowCardinality(String),
    retention_days UInt16
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(ts)
ORDER BY (app_num, ts)
TTL toDateTime(ts) + toIntervalDay(retention_days)
SETTINGS non_replicated_deduplication_window = 1000;

-- Cron monitor check-ins.
CREATE TABLE IF NOT EXISTS errors.check_ins
(
    app_num UInt32,
    ts DateTime64(3, 'UTC'),
    check_in_id String,
    monitor_slug LowCardinality(String),
    status LowCardinality(String),
    duration_seconds Float64,
    environment LowCardinality(String),
    retention_days UInt16
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(ts)
ORDER BY (app_num, monitor_slug, ts)
TTL toDateTime(ts) + toIntervalDay(retention_days)
SETTINGS non_replicated_deduplication_window = 1000;

-- How many of each category were accepted or dropped, per app and minute.
-- outcome: accepted, filtered, rate_limited, invalid, client_discard.
CREATE TABLE IF NOT EXISTS errors.outcomes
(
    app_num UInt32,
    minute DateTime('UTC'),
    category LowCardinality(String),
    outcome LowCardinality(String),
    reason LowCardinality(String),
    quantity UInt64
)
ENGINE = SummingMergeTree(quantity)
PARTITION BY toYYYYMM(minute)
ORDER BY (app_num, minute, category, outcome, reason)
TTL minute + INTERVAL 400 DAY
SETTINGS non_replicated_deduplication_window = 1000;

-- The live keys, written by the app as whole snapshots (see
-- app_keys_snapshots), with what intake decides by. Intake reads the newest
-- snapshot only. Per key: the websites it may be used from (host names, a
-- leading `*.` for the hosts below one, empty for any) and its own events a
-- minute. Per app: the percent of the team's monthly quota it may use. Per
-- team: whether it has logs, the bytes a day it may store and for how long.
CREATE TABLE IF NOT EXISTS errors.app_keys
(
    snapshot UInt64,
    key String,
    app_num UInt32,
    app_id String,
    team_id String,
    monthly_quota UInt32,
    retention_days UInt16,
    rate_per_minute UInt32,
    logs_on UInt8 DEFAULT 0,
    logs_daily_bytes UInt64 DEFAULT 0,
    logs_retention_days UInt16 DEFAULT 14,
    allowed_origins Array(String) DEFAULT [],
    app_quota_share UInt8 DEFAULT 100,
    written DateTime('UTC') DEFAULT now()
)
ENGINE = MergeTree
ORDER BY (snapshot, key)
TTL written + INTERVAL 1 DAY;

-- One row per snapshot, written after its keys, so a snapshot with no
-- keys (no team has errors) still replaces the one before.
CREATE TABLE IF NOT EXISTS errors.app_keys_snapshots
(
    snapshot UInt64,
    rows UInt32,
    written DateTime('UTC') DEFAULT now()
)
ENGINE = MergeTree
ORDER BY snapshot
TTL written + INTERVAL 1 DAY;

-- Source maps by debug ID: per map one row of kind 'map' (the map's JSON without sourcesContent, name the
-- minified file's URL) and one row of kind 'source' per original source
-- (name its index in sources). The app writes; intake reads.
CREATE TABLE IF NOT EXISTS errors.source_files
(
    app_num UInt32,
    debug_id UUID,
    kind LowCardinality(String),
    name String,
    content String CODEC(ZSTD(3)),
    uploaded DateTime64(3, 'UTC') DEFAULT now64(3),
    -- The content's size, kept apart so a team's total reads no content.
    size UInt64 MATERIALIZED length(content)
)
ENGINE = ReplacingMergeTree(uploaded)
ORDER BY (app_num, debug_id, kind, name)
TTL toDateTime(uploaded) + INTERVAL 90 DAY;

-- One row per log line, written by intake. `id` is random; a line's public
-- id is its ts in nanoseconds and id in hex. `observed` is when ClickHouse
-- wrote the row, which live tail follows. `pattern` masks what varies in
-- the body (UUIDs, e-mail addresses, IPs, quoted strings, hex, numbers).
-- The body's index serves log-query.ts's `lower(body) LIKE '%term%'`: 4-grams
-- in 32 KiB a granule skip the granules without a rare term (an id, a UUID,
-- a word no line has) at about 4 percent of the table. 3-grams in 64 KiB
-- fill up with hex ids, and LIKE '%term%' can use neither a token bloom
-- filter nor the text index for one word.
CREATE TABLE IF NOT EXISTS errors.logs
(
    app_num UInt32,
    id UInt64,
    ts DateTime64(9, 'UTC') CODEC(Delta, ZSTD(1)),
    observed DateTime64(3, 'UTC') DEFAULT now64(3) CODEC(Delta, ZSTD(1)),
    severity_number UInt8,
    severity_text LowCardinality(String),
    body String CODEC(ZSTD(3)),
    service LowCardinality(String),
    environment LowCardinality(String),
    release LowCardinality(String),
    source LowCardinality(String),
    trace_id String CODEC(ZSTD(1)),
    span_id String CODEC(ZSTD(1)),
    attributes Map(LowCardinality(String), String) CODEC(ZSTD(1)),
    bytes UInt32,
    retention_days UInt16,
    pattern String MATERIALIZED
        replaceRegexpAll(
            replaceRegexpAll(
                replaceRegexpAll(
                    replaceRegexpAll(
                        replaceRegexpAll(
                            replaceRegexpAll(
                                replaceRegexpAll(
                                    replaceRegexpAll(
                                        substring(body, 1, 1024),
                                        '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}',
                                        '<*>'),
                                    '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}',
                                    '<*>'),
                                '\\b\\d{1,3}(\\.\\d{1,3}){3}\\b',
                                '<*>'),
                            '"[^"]*"',
                            '<*>'),
                        -- A single-quoted value opens after a start or a non-letter and
                        -- closes before an end or a non-letter, within a line, so
                        -- "Bob's order, don't retry" keeps its apostrophes. RE2 has
                        -- no lookbehind: the boundaries are captured and put back. Twice,
                        -- since one match takes the boundary the next one needs ('a' 'b').
                        '(^|[^\\pL])\'[^\'\n]*\'([^\\pL]|$)',
                        '\\1<*>\\2'),
                    '(^|[^\\pL])\'[^\'\n]*\'([^\\pL]|$)',
                    '\\1<*>\\2'),
                '\\b0[xX][0-9a-fA-F]+\\b|\\b[0-9a-fA-F]*\\d[0-9a-fA-F]*\\b',
                '<*>'),
            '\\d+',
            '<*>') CODEC(ZSTD(3)),
    pattern_hash UInt64 MATERIALIZED cityHash64(pattern),
    INDEX body_ngrams lower(body) TYPE ngrambf_v1(4, 32768, 2, 0) GRANULARITY 1,
    INDEX trace_idx trace_id TYPE bloom_filter(0.01) GRANULARITY 4,
    INDEX attr_keys mapKeys(attributes) TYPE bloom_filter(0.01) GRANULARITY 1,
    INDEX attr_values mapValues(attributes) TYPE bloom_filter(0.01) GRANULARITY 1,
    INDEX observed_idx observed TYPE minmax GRANULARITY 1,
    INDEX pattern_idx pattern_hash TYPE bloom_filter(0.01) GRANULARITY 4
)
ENGINE = MergeTree
PARTITION BY toDate(ts)
ORDER BY (app_num, ts)
TTL toDateTime(ts) + toIntervalDay(retention_days)
-- Intake sends each batch with a token, the same on every try, so a batch
-- whose answer was lost is kept once.
SETTINGS non_replicated_deduplication_window = 1000;

-- Lines and bytes per app, minute (of the line's time), severity range (1
-- trace to 6 fatal) and environment, summed as lines arrive: the volume
-- chart and usage read this rather than the lines.
CREATE TABLE IF NOT EXISTS errors.logs_volume
(
    app_num UInt32,
    minute DateTime('UTC'),
    severity_range UInt8,
    environment LowCardinality(String),
    lines UInt64,
    bytes UInt64
)
ENGINE = SummingMergeTree((lines, bytes))
PARTITION BY toYYYYMM(minute)
ORDER BY (app_num, minute, severity_range, environment)
TTL minute + INTERVAL 400 DAY
SETTINGS non_replicated_deduplication_window = 1000;

-- The view runs as the user who made it, so a user that may only insert
-- into errors.logs is enough to write lines. Without SQL SECURITY DEFINER
-- ClickHouse checks the inserting user's SELECT on the columns the view
-- reads, and an insert that fails there has already written its rows: intake
-- would try the batch again and keep it twice.
CREATE MATERIALIZED VIEW IF NOT EXISTS errors.logs_volume_mv
TO errors.logs_volume
DEFINER = CURRENT_USER SQL SECURITY DEFINER
AS SELECT
    app_num,
    toStartOfMinute(ts) AS minute,
    toUInt8(intDiv(greatest(severity_number, 1) - 1, 4) + 1) AS severity_range,
    environment,
    count() AS lines,
    sum(bytes) AS bytes
FROM errors.logs
GROUP BY app_num, minute, severity_range, environment;
