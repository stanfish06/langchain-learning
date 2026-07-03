import type { Database } from "better-sqlite3";

export const ensureMemorySchema = (db: Database) => {
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");

    db.exec(`
        -- One row per memory file. 'hash' drives the startup reconcile:
        -- if the sha256 of the file on disk differs, reindex that file.
        CREATE TABLE IF NOT EXISTS files (
            id      TEXT PRIMARY KEY,                              -- slug, matches frontmatter id and filename
            path    TEXT NOT NULL UNIQUE,                          -- relative to repo root, e.g. memory/notes/foo.md
            type    TEXT NOT NULL CHECK (type IN ('note', 'session')),
            title   TEXT NOT NULL,
            created TEXT NOT NULL,                                 -- ISO date, from frontmatter
            updated TEXT NOT NULL,
            hash    TEXT NOT NULL
        );

        -- Full-text index, one row per '##' section. FTS5 virtual table used
        -- directly as storage: heading/body are searchable, UNINDEXED columns
        -- are carried along for filtering/ordering but not tokenized.
        CREATE VIRTUAL TABLE IF NOT EXISTS sections USING fts5(
            heading,
            body,
            file_id UNINDEXED,
            position UNINDEXED,
            tokenize = 'porter unicode61'
        );

        CREATE TABLE IF NOT EXISTS topics (
            name TEXT PRIMARY KEY
        ) WITHOUT ROWID;

        CREATE TABLE IF NOT EXISTS file_topics (
            file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
            topic   TEXT NOT NULL REFERENCES topics(name),
            PRIMARY KEY (file_id, topic)
        ) WITHOUT ROWID;
    `);
};

export interface SearchHit {
    id: string;
    title: string;
    type: "note" | "session";
    created: string;
    topics: string;
    heading: string;
    snippet: string;
}

export interface SearchFilters {
    query?: string;
    topic?: string;
    after?: string;
    before?: string;
}

export const searchMemory = (db: Database, filters: SearchFilters, limit = 10): SearchHit[] => {
    const where: string[] = [];
    const params: Record<string, string | number> = { limit };

    if (filters.query) {
        where.push("sections MATCH @query");
        params.query = filters.query;
    }
    if (filters.topic) {
        where.push("f.id IN (SELECT file_id FROM file_topics WHERE topic = @topic)");
        params.topic = filters.topic;
    }
    if (filters.after) {
        where.push("f.created >= @after");
        params.after = filters.after;
    }
    if (filters.before) {
        where.push("f.created <= @before");
        params.before = filters.before;
    }
    if (where.length === 0) where.push("1=1");

    const sql = `
        SELECT
            f.id, f.title, f.type, f.created,
            (SELECT group_concat(topic, ', ') FROM file_topics WHERE file_id = f.id) AS topics,
            s.heading,
            ${filters.query
            ? "snippet(sections, 1, '>>', '<<', '…', 12) AS snippet"
            : "substr(s.body, 1, 80) AS snippet, min(s.position) AS _pos"}
        FROM sections s
        JOIN files f ON f.id = s.file_id
        WHERE ${where.join(" AND ")}
        ${filters.query ? "" : "GROUP BY f.id"}
        ORDER BY ${filters.query ? "rank" : "f.created DESC"}
        LIMIT @limit
    `;
    return (db.prepare(sql).all(params) as (SearchHit & { _pos?: number })[])
        .map(({ _pos, ...hit }) => hit);
};
