import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

interface OwnerRow {
    token_hash: string;
    used_at: number | null;
    created_at: number;
}

function hashToken(token: string): string {
    return createHash("sha256").update(token).digest("hex");
}

/** First-boot single-owner sign-in link stored in SQLite and usable exactly once. */
export class OwnerAccessService {
    readonly #db: DatabaseSync;
    #initialToken: string | undefined;

    constructor(db: DatabaseSync) {
        this.#db = db;
        const row = db.prepare("SELECT * FROM owner_sign_in WHERE id = 1").get() as
            OwnerRow | undefined;

        if (row === undefined) {
            const token = randomBytes(24).toString("base64url");

            db.prepare(
                `INSERT INTO owner_sign_in (id, token_hash, used_at, created_at)
                 VALUES (1, ?, NULL, ?)`,
            ).run(hashToken(token), Date.now());
            this.#initialToken = token;
        }
    }

    /** Plaintext link token for the first boot only, returned once. */
    takeInitialToken(): string | undefined {
        const token = this.#initialToken;

        this.#initialToken = undefined;

        return token;
    }

    /** Consume the one-time sign-in token; false if unknown or already used. */
    exchange(token: string): boolean {
        const hash = hashToken(token);
        const result = this.#db
            .prepare(
                "UPDATE owner_sign_in SET used_at = ? WHERE id = 1 AND token_hash = ? AND used_at IS NULL",
            )
            .run(Date.now(), hash);

        return Number(result.changes) > 0;
    }

    initialized(): boolean {
        const row = this.#db.prepare("SELECT used_at FROM owner_sign_in WHERE id = 1").get() as
            { used_at: number | null } | undefined;

        return row?.used_at != null;
    }
}
