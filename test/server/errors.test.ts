// `AppError` maps semantic core error codes to HTTP status codes in `http/errors.ts`, keeping legacy `HttpError` working.
import assert from "node:assert/strict";
import { test } from "vitest";
import {
    AppError,
    type AppErrorCode,
    ChooseModelError,
    HttpError,
} from "../../src/server/kernel/errors.ts";
import { APP_ERROR_STATUS, httpErrorOf, httpStatusFor } from "../../src/server/http/errors.ts";

test("every AppErrorCode maps to its expected HTTP status code", () => {
    const expected: Record<AppErrorCode, number> = {
        invalid: 400,
        unauthorized: 401,
        forbidden: 403,
        not_found: 404,
        method_not_allowed: 405,
        timeout: 408,
        conflict: 409,
        gone: 410,
        too_large: 413,
        unsupported_media: 415,
        rate_limited: 429,
        internal: 500,
        not_implemented: 501,
        bad_gateway: 502,
        unavailable: 503,
    };

    assert.deepEqual(APP_ERROR_STATUS, expected);

    for (const [code, status] of Object.entries(expected) as [AppErrorCode, number][]) {
        const error = new AppError(code, `msg-${code}`);

        assert.equal(httpStatusFor(error), status);
        assert.deepEqual(httpErrorOf(error), { status, message: `msg-${code}` });
    }
});

test("HttpError and ChooseModelError continue to map, while unexpected errors default to 500", () => {
    assert.deepEqual(httpErrorOf(new HttpError(418, "teapot")), {
        status: 418,
        message: "teapot",
    });
    assert.equal(httpStatusFor(new ChooseModelError("conflict", "choose")), 409);
    assert.equal(httpErrorOf(new Error("boom")), undefined);
    assert.equal(httpStatusFor(new Error("boom")), 500);
    assert.equal(httpErrorOf("plain string"), undefined);
    assert.equal(httpStatusFor("plain string"), 500);
});
