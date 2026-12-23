// Calls to the server's API (`api`, `apiRequest`), and the errors they throw. `store.js` re-exports `api`.

/** The account in this tab changed (`reloadAccount` in `store.js`): no request goes out until the page loads again. */
export let changingAccount = false;

/** Refuse every request from now on: the page is about to load again for another account. */
export function stopRequests() {
    changingAccount = true;
}

export class ApiError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

export const NETWORK_ERROR_MESSAGE =
    "Cannot reach the server — check your connection and try again.";

/** Whether a thrown error is a raw browser network failure rather than an API or abort error. */
export function isNetworkError(error) {
    if (error?.name === "AbortError") {
        return false;
    }

    return /^(Failed to fetch|Load failed|NetworkError)/i.test(error?.message ?? "");
}

function parseErrorMessage(status, text) {
    try {
        const parsed = text ? JSON.parse(text) : {};

        if (typeof parsed?.error === "string" && parsed.error !== "") {
            return parsed.error;
        }
    } catch {
        const looksHtml = /^\s*<(?:!doctype|html)\b/i.test(text);

        if (looksHtml) {
            return status === 524 || status === 504
                ? `Request timed out (HTTP ${status}). The server may still be finishing in the background.`
                : `Proxy or server error (HTTP ${status}).`;
        }

        if (text) {
            return text;
        }
    }

    return `HTTP ${status}`;
}

/**
 * Call the server's API with shared sign-out guard, `X-Pocket: 1` header, and network error handling.
 * `options.responseType` supports `"json"` (default), `"text"`, `"blob"`, and `"response"`.
 */
export async function apiRequest(path, body, options = {}) {
    if (changingAccount) {
        throw new ApiError(401, "Signed out. Reload Pi Pocket.");
    }

    const responseType = options.responseType ?? "json";
    const init = {
        method: body === undefined && !options.method ? "GET" : (options.method ?? "POST"),
        headers: { "X-Pocket": "1", ...(options.headers ?? {}) },
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.keepalive ? { keepalive: true } : {}),
        ...(options.cache ? { cache: options.cache } : {}),
    };

    if (body !== undefined) {
        if (body instanceof Blob) {
            init.body = body;
            init.headers["content-type"] = body.type || "application/octet-stream";
        } else {
            init.body = JSON.stringify(body);
            init.headers["content-type"] = "application/json";
        }
    }

    let response;

    try {
        response = await fetch(`/api/${path}`, init);
    } catch (error) {
        if (isNetworkError(error)) {
            throw new ApiError(0, NETWORK_ERROR_MESSAGE);
        }

        throw error;
    }

    if (responseType === "response") {
        return response;
    }

    if (responseType === "blob") {
        if (!response.ok) {
            throw new ApiError(
                response.status,
                parseErrorMessage(response.status, await response.text()),
            );
        }

        return response.blob();
    }

    const text = await response.text();

    if (!response.ok) {
        throw new ApiError(response.status, parseErrorMessage(response.status, text));
    }

    if (responseType === "text") {
        return text;
    }

    try {
        return text ? JSON.parse(text) : {};
    } catch {
        throw new ApiError(response.status, parseErrorMessage(response.status, text));
    }
}

/**
 * Call the server's API and parse JSON: a GET without `body`, a POST with one, or `options.method`; `options.signal`
 * stops it, and `options.keepalive` lets it finish after the page goes.
 */
export async function api(path, body, options = {}) {
    return apiRequest(path, body, { ...options, responseType: "json" });
}
