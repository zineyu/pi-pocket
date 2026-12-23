import assert from "node:assert/strict";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { describe, test } from "vitest";
import { AppError, HttpError } from "../../src/server/kernel/errors.ts";
import {
    compileParser,
    formatValidationErrors,
    parseIntParam,
    parseWith,
} from "../../src/server/kernel/validate.ts";
import { httpErrorOf } from "../../src/server/http/errors.ts";
import { ApiRouter } from "../../src/server/http/router.ts";

function fakeRequest(body?: unknown): IncomingMessage {
    const payload = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
    const stream = Readable.from(payload.length === 0 ? [] : [payload]);

    return Object.assign(stream, {
        headers: { "content-type": "application/json" },
    }) as unknown as IncomingMessage;
}

function fakeResponse(): {
    response: ServerResponse;
    status: () => number;
    body: () => unknown;
} {
    let statusCode = 0;
    const chunks: Buffer[] = [];
    const res = {
        headersSent: false,
        writableEnded: false,
        writeHead(code: number) {
            statusCode = code;
            res.headersSent = true;
        },
        end(chunk?: string | Buffer) {
            if (chunk !== undefined) {
                chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            }

            res.writableEnded = true;
        },
    };

    return {
        response: res as unknown as ServerResponse,
        status: () => statusCode,
        body: () => JSON.parse(Buffer.concat(chunks).toString("utf8")),
    };
}

describe("kernel/validate", () => {
    test("parseWith validates strictly and throws AppError('invalid')", () => {
        const schema = obj({ name: str({ minLength: 1 }), count: opt(int({ minimum: 0 })) });

        assert.deepEqual(parseWith(schema, { name: "pi" }), { name: "pi" });
        assert.deepEqual(parseWith(schema, { name: "pi", count: 3 }), { name: "pi", count: 3 });

        assert.throws(
            () => parseWith(schema, { name: "", count: -1 }),
            (error: unknown) => {
                assert.ok(error instanceof AppError);
                assert.equal(error.code, "invalid");
                assert.match(error.message, /name/);

                return true;
            },
        );
    });

    test("parseWith supports coercion for loosely typed inputs", () => {
        const querySchema = obj({ limit: opt(int({ minimum: 1 })), active: opt(bool()) });

        assert.deepEqual(
            parseWith(querySchema, { limit: "25", active: "true" }, { coerce: true }),
            {
                limit: 25,
                active: true,
            },
        );

        assert.throws(
            () => parseWith(querySchema, { limit: "nope" }, { coerce: true }),
            (error: unknown) => error instanceof AppError && error.code === "invalid",
        );
    });

    test("compileParser reuses validator and prefixes optional label", () => {
        const parse = compileParser(obj({ id: int() }), { label: "Payload" });

        assert.deepEqual(parse({ id: 7 }), { id: 7 });
        assert.throws(
            () => parse({ id: "bad" }),
            (error: unknown) => {
                assert.ok(error instanceof AppError);
                assert.equal(error.code, "invalid");
                assert.ok(error.message.startsWith("Payload: "));

                return true;
            },
        );
    });

    test("formatValidationErrors formats paths, deduplicates, and caps at 4 entries", () => {
        assert.equal(formatValidationErrors([]), "Invalid input");
        assert.equal(
            formatValidationErrors([
                { path: "/a/b", keyword: "type", message: "must be string" },
                { path: "/a/b", keyword: "type", message: "must be string" },
                { path: "", keyword: "required", message: "missing x" },
                { path: "/c", keyword: "minimum", message: ">= 0" },
                { path: "/d", keyword: "type", message: "must be boolean" },
                { path: "/e", keyword: "type", message: "ignored fifth" },
            ]),
            "a.b: must be string; missing x; c: >= 0; d: must be boolean",
        );
    });

    test("parseIntParam enforces whole safe integers and bounds", () => {
        assert.equal(parseIntParam("0", "id", { min: 0 }), 0);
        assert.equal(parseIntParam("42", "id", { min: 1, max: 100 }), 42);
        assert.equal(parseIntParam("-5", "offset"), -5);

        for (const bad of [undefined, "", "1.5", "12abc", "NaN", "9999999999999999999999"]) {
            assert.throws(
                () => parseIntParam(bad, "id"),
                (error: unknown) => {
                    assert.ok(error instanceof AppError);
                    assert.equal(error.code, "invalid");
                    assert.match(error.message, /id must be a whole number/);

                    return true;
                },
            );
        }

        assert.throws(
            () => parseIntParam("0", "count", { min: 1 }),
            (error: unknown) => error instanceof AppError && /at least 1/.test(error.message),
        );
        assert.throws(
            () => parseIntParam("11", "count", { max: 10 }),
            (error: unknown) => error instanceof AppError && /at most 10/.test(error.message),
        );
    });
});

describe("ApiRouter declarative validation and HttpError", () => {
    test("validates body and query schemas before invoking handler", async () => {
        type Ctx = { request: IncomingMessage; response: ServerResponse; url: URL };
        const router = new ApiRouter<Ctx>().post(
            "/items",
            {
                body: obj({ title: str({ minLength: 1 }) }),
                query: obj({ limit: opt(int({ minimum: 1 })), dry: opt(bool()) }),
            },
            ({ body, query }) => ({ title: body.title, limit: query.limit ?? 10, dry: query.dry }),
        );

        const ok = fakeResponse();

        await router.dispatch(
            {
                request: fakeRequest({ title: "hello" }),
                response: ok.response,
                url: new URL("http://localhost/items?limit=5&dry=true"),
            },
            "POST",
            "/items",
        );

        assert.equal(ok.status(), 200);
        assert.deepEqual(ok.body(), { title: "hello", limit: 5, dry: true });

        const badBody = fakeResponse();

        await assert.rejects(
            () =>
                router.dispatch(
                    {
                        request: fakeRequest({ title: "" }),
                        response: badBody.response,
                        url: new URL("http://localhost/items"),
                    },
                    "POST",
                    "/items",
                ),
            (error: unknown) => error instanceof AppError && error.code === "invalid",
        );

        const badQuery = fakeResponse();

        await assert.rejects(
            () =>
                router.dispatch(
                    {
                        request: fakeRequest({ title: "ok" }),
                        response: badQuery.response,
                        url: new URL("http://localhost/items?limit=0"),
                    },
                    "POST",
                    "/items",
                ),
            (error: unknown) => error instanceof AppError && error.code === "invalid",
        );
    });

    test("httpErrorOf maps HttpError and AppError uniformly", () => {
        assert.deepEqual(httpErrorOf(new HttpError(403, "no")), { status: 403, message: "no" });
        assert.deepEqual(httpErrorOf(new AppError("invalid", "bad")), {
            status: 400,
            message: "bad",
        });
        assert.equal(httpErrorOf(new Error("boom")), undefined);
    });
});
