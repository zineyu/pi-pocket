import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS } from "./migrations.ts";

export interface PocketDatabase {
    readonly sqlite: DatabaseSync;
    checkpoint(): void;
    close(): void;
}

/** Execute `fn` inside a uniquely named SQLite savepoint safe for nested calls. */
export function withSavepoint<T>(db: DatabaseSync, fn: () => T): T {
    const name = `sp_${randomBytes(6).toString("hex")}`;

    db.exec(`SAVEPOINT ${name};`);

    try {
        const result = fn();

        db.exec(`RELEASE ${name};`);

        return result;
    } catch (error) {
        db.exec(`ROLLBACK TO ${name}; RELEASE ${name};`);

        throw error;
    }
}

export function openDatabase(dbPath: string): PocketDatabase {
    if (dbPath !== ":memory:") {
        mkdirSync(dirname(dbPath), { recursive: true });
    }

    const sqlite = new DatabaseSync(dbPath);

    if (dbPath !== ":memory:") {
        sqlite.exec("PRAGMA journal_mode = WAL;");
    }

    sqlite.exec("PRAGMA foreign_keys = ON;");
    sqlite.exec("PRAGMA busy_timeout = 5000;");
    sqlite.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            applied_at INTEGER NOT NULL
        );
    `);

    const applied = new Set<number>(
        (
            sqlite.prepare("SELECT version FROM schema_migrations").all() as Array<{
                version: number;
            }>
        ).map((row) => row.version),
    );
    const recordMigration = sqlite.prepare(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
    );

    for (const migration of MIGRATIONS) {
        if (applied.has(migration.version)) {
            continue;
        }

        sqlite.exec("BEGIN IMMEDIATE;");

        try {
            sqlite.exec(migration.sql);
            recordMigration.run(migration.version, Date.now());
            sqlite.exec("COMMIT;");
        } catch (error) {
            sqlite.exec("ROLLBACK;");

            throw error;
        }
    }

    const checkpoint = (): void => {
        if (dbPath !== ":memory:") {
            sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        }
    };

    return {
        sqlite,
        checkpoint,
        close() {
            try {
                checkpoint();
            } finally {
                sqlite.close();
            }
        },
    };
}
