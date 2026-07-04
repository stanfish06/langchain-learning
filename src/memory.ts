import matter from "gray-matter";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { createHash } from "node:crypto";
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

// FTS5 MATCH has its own query syntax where bare '-', ':', '*' etc. are
// operators ('write-through' errors as a column filter). Quote each term so
// arbitrary text is always a valid query; quoted terms still get stemmed.
const toFtsQuery = (query: string) =>
    query
        .split(/\s+/)
        .filter(Boolean)
        .map((term) => `"${term.replace(/"/g, '""')}"`)
        .join(" ");

export const searchMemory = (db: Database, filters: SearchFilters, limit = 10): SearchHit[] => {
    const where: string[] = [];
    const params: Record<string, string | number> = { limit };

    if (filters.query) {
        where.push("sections MATCH @query");
        params.query = toFtsQuery(filters.query);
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

export type memoryMarkdown = {
    path: string,
    frontmatter: {
        title: string,
        id: string,
        type: "note" | "session",
        author: {
            name: string,
        },
        createdAt: string,
        updatedAt: string,
        topics: string[]
    },
    body: string,
}

const splitSections = (body: string): { heading: string; body: string }[] => {
    const sections: { heading: string; body: string }[] = [];
    let heading = "";
    let lines: string[] = [];
    const flush = () => {
        const text = lines.join("\n").trim();
        if (text || heading) sections.push({ heading, body: text });
        lines = [];
    };
    for (const line of body.split("\n")) {
        const match = line.match(/^##\s+(.*)/);
        if (match) {
            flush();
            heading = (match[1] ?? "").trim();
        } else {
            lines.push(line);
        }
    }
    flush();
    if (sections.length === 0) sections.push({ heading: "", body: "" });
    return sections;
};

export const indexMemory = (db: Database, memoryData: memoryMarkdown, hash: string) => {
    const fm = memoryData.frontmatter;
    db.transaction(() => {
        db.prepare(`
            INSERT INTO files (id, path, type, title, created, updated, hash)
            VALUES (@id, @path, @type, @title, @created, @updated, @hash)
            ON CONFLICT (id) DO UPDATE SET
                path = excluded.path,
                type = excluded.type,
                title = excluded.title,
                updated = excluded.updated,
                hash = excluded.hash
        `).run({
            id: fm.id,
            path: memoryData.path,
            type: fm.type,
            title: fm.title,
            created: fm.createdAt,
            updated: fm.updatedAt,
            hash,
        });

        db.prepare("DELETE FROM sections WHERE file_id = ?").run(fm.id);
        const insertSection = db.prepare(
            "INSERT INTO sections (heading, body, file_id, position) VALUES (?, ?, ?, ?)");
        splitSections(memoryData.body)
            .forEach((s, i) => insertSection.run(s.heading, s.body, fm.id, i));

        db.prepare("DELETE FROM file_topics WHERE file_id = ?").run(fm.id);
        const insertTopic = db.prepare("INSERT OR IGNORE INTO topics (name) VALUES (?)");
        const insertFileTopic = db.prepare(
            "INSERT INTO file_topics (file_id, topic) VALUES (?, ?)");
        for (const topic of fm.topics) {
            insertTopic.run(topic);
            insertFileTopic.run(fm.id, topic);
        }
    })();
};

export const writeMemory = async (db: Database, memoryData: memoryMarkdown) => {
    const markdownString = matter.stringify(memoryData.body, memoryData.frontmatter);
    await mkdir(dirname(memoryData.path), { recursive: true });
    await writeFile(memoryData.path, markdownString);
    indexMemory(db, memoryData, createHash("sha256").update(markdownString).digest("hex"));
};
