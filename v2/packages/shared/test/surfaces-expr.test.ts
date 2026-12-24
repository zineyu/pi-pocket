import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
    FUNCTIONS,
    MAX_DEPTH,
    bytes,
    checkExpr,
    evaluate,
    evaluateComputed,
    isExpr,
    pointer,
    readPath,
    textOf,
} from "../src/surfaces-expr.ts";

describe("surfaces expression evaluator", () => {
    test("pointer escaping and path reads across data, computed and row scopes", () => {
        assert.deepEqual(pointer(""), []);
        assert.deepEqual(pointer("/"), []);
        assert.deepEqual(pointer("/a/b~1c/d~0e"), ["a", "b/c", "d~e"]);
        assert.deepEqual(pointer("relative"), ["relative"]);
        assert.equal(pointer(12), undefined);

        const scope = {
            data: { "a/b": { "c~d": 7 }, rows: [{ size: 2 }, { size: 4 }] },
            computed: { total: 6 },
            row: { size: 9, nested: { name: "row" } },
        };

        assert.equal(readPath("/a~1b/c~0d", scope), 7);
        assert.equal(readPath("/$/total", scope), 6);
        assert.equal(readPath("size", scope), 9);
        assert.equal(readPath("nested.name", scope), undefined);
        assert.equal(readPath("/rows/0/size", scope), 2);
        assert.equal(readPath("/rows/1/size", scope), 4);
        assert.equal(readPath("/rows/01/size", scope), undefined);
        assert.equal(readPath("/missing/x", scope), undefined);
        assert.equal(readPath(undefined, scope), undefined);
    });

    test("evaluates literals, closed calls, computed values and safe depth limits", () => {
        const scope = {
            data: {
                value: 4200000000,
                text: "hi ${/name}",
                empty: "",
                rows: [
                    { size: 10, active: true, name: "a" },
                    { size: 20, active: false, name: "b" },
                    { size: 30, active: true, name: "c" },
                ],
            },
        };

        assert.equal(evaluate("literal", scope), "literal");
        assert.equal(evaluate({ "@path": "/value" }, scope), 4200000000);
        assert.equal(
            evaluate({ "@call": "bytes", args: { value: { "@path": "/value" } } }, scope),
            "4.2 GB",
        );
        assert.equal(
            evaluate({ "@call": "sum", args: { list: "/rows", field: "size" } }, scope),
            60,
        );
        assert.equal(
            evaluate(
                {
                    "@call": "sum",
                    args: { list: { "@path": "/rows" }, field: "size", where: "active" },
                },
                scope,
            ),
            40,
        );
        assert.equal(
            evaluate({ "@call": "count", args: { list: "/rows", where: "!active" } }, scope),
            1,
        );
        assert.deepEqual(
            evaluate(
                { "@call": "pick", args: { list: "/rows", field: "name", where: "active" } },
                scope,
            ),
            ["a", "c"],
        );
        assert.equal(
            evaluate(
                { "@call": "formatString", args: { value: "hi ${/data/name}" } },
                { data: { name: "x", data: { name: "x" } } },
            ),
            "hi x",
        );
        assert.equal(
            evaluate(
                {
                    "@call": "pluralize",
                    args: {
                        count: { "@call": "count", args: { list: "/rows" } },
                        one: "item",
                        other: "items",
                    },
                },
                scope,
            ),
            "items",
        );
        assert.equal(
            evaluate(
                {
                    "@call": "eq",
                    args: { a: { "@call": "sum", args: { list: "/rows", field: "size" } }, b: 60 },
                },
                scope,
            ),
            true,
        );
        assert.equal(evaluate({ "@call": "gt", args: { a: 4, b: 3 } }, scope), true);
        assert.equal(evaluate({ "@call": "not", args: { value: false } }, scope), true);
        assert.equal(
            evaluate(
                {
                    "@call": "and",
                    args: { values: [true, { "@call": "gt", args: { a: 2, b: 1 } }] },
                },
                scope,
            ),
            true,
        );
        assert.equal(
            evaluate(
                { "@call": "or", args: { a: false, b: { "@call": "eq", args: { a: 1, b: 2 } } } },
                scope,
            ),
            false,
        );

        assert.equal(textOf(null), "");
        assert.equal(textOf("x"), "x");
        assert.equal(textOf({ a: 1 }), '{"a":1}');
        assert.equal(bytes(0), "0 B");
        assert.equal(bytes(1500), "1.5 kB");
        assert.equal(bytes(-4), "0 B");

        const computed = evaluateComputed(
            {
                doubled: 2,
                based: { "@call": "gt", args: { a: { "@path": "/$/doubled" }, b: 1 } },
                missing: { "@path": "/nope" },
            },
            scope.data,
        );

        assert.deepEqual({ ...computed }, { doubled: 2, based: true, missing: undefined });
        assert.equal(FUNCTIONS.length, 11);
        assert.equal(isExpr({ "@path": "/x" }), true);
        assert.equal(isExpr({ "@path": 1 }), true);
        assert.equal(isExpr({ path: "/x" }), false);
        assert.equal(isExpr([]), false);

        let nested: unknown = { "@path": "/x" };

        for (let index = 0; index < MAX_DEPTH + 2; index += 1) {
            nested = { "@call": "not", args: { value: nested } };
        }

        assert.equal(evaluate({ "@path": "/x" }, { data: { x: true } }, MAX_DEPTH), undefined);
        assert.equal(evaluate(nested, { data: { x: true } }), false);
    });

    test("checkExpr accepts closed valid expressions and reports invalid nesting/calls", () => {
        assert.equal(checkExpr({ "@path": "/x/y" }), undefined);
        assert.equal(checkExpr({ "@path": 3 }), "@path needs a path string");
        assert.equal(checkExpr({ "@call": "nope", args: {} }), 'unknown function "nope"');
        assert.equal(checkExpr({ "@call": "sum", args: [] }), "args must be an object");
        assert.equal(checkExpr({ "@call": "sum", args: { list: 5 } }), "list must be a path");
        assert.equal(
            checkExpr({ "@call": "sum", args: { list: { "@path": "/rows" }, field: "size" } }),
            undefined,
        );

        const array = [{ "@path": "/ok" }, { "@call": "unknown", args: {} }];

        assert.match(checkExpr(array) ?? "", /unknown function/);

        let deep: unknown = { "@path": "/x" };

        for (let index = 0; index < MAX_DEPTH; index += 1) {
            deep = { "@call": "not", args: { value: deep } };
        }

        assert.equal(checkExpr(deep), "an expression nests too deep");
    });
});
