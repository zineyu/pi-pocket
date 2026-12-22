// Session list chrome components: header, search bar, tabs/filters, empty state, pager, selection bar, and focus movement.
import { goBack, routeUnder } from "../core/back.js";
import { canSteer, navigate, openSheet, store } from "../core/store.js";
import { APPLE, html, Icon, Slide, useSlide } from "../core/ui.js";
import { PAGE_SIZE, SessionCount } from "./session-groups.js";

/**
 * The marker under the open tab, measured again when `at` changes and as the tabs resize: in a component of its own, so
 * that a resize, a sidebar's drag at every frame, draws only the marker and not the whole list.
 */
export function TabMarker({ tabs, at }) {
    return html`<${Slide} box=${useSlide(tabs, "button.on", "x", at)} axis="x" />`;
}

export const TABS = [
    ["priority", "Priority", "shield"],
    ["recent", "Recent", "clock"],
    ["folders", "Folders", "folder"],
    ["archived", "Archived", "archive"],
];

export const tabOf = (group) =>
    group === "folder" ? "folders" : group === "priority" ? "priority" : "recent";

/**
 * What the full list searched for and how far it was scrolled, kept while the tab lives: on a phone the list goes when a
 * session opens, and back from the session shows it again as it was.
 */
export const listKept = { query: "", scroll: {}, folds: new Set() };
export const drawerKept = { folds: new Set() };

addEventListener("pocket:signedOut", () => {
    for (const kept of [listKept, drawerKept]) {
        kept.folds = new Set();
    }
});
export const OPEN_ROWS = ".session-group:not(.kept, .closed) .session-row";
export const VISIBLE_SESSION = `${OPEN_ROWS}[data-id] > .session`;

/** Move focus only. Enter or Space opens the session or changes tabs. Leave Alt+arrows to the app. */
export function moveFocus(event) {
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.isComposing) {
        return;
    }

    const tabs = event.currentTarget.matches("[role=tablist]");
    const keys = tabs ? ["ArrowLeft", "ArrowRight", "Home", "End"] : ["ArrowUp", "ArrowDown"];
    const selector = tabs ? "[role=tab]" : `${OPEN_ROWS} > :is(.session, .family-more)`;

    if (!keys.includes(event.key) || !event.target.matches(selector)) {
        return;
    }

    const buttons = [...event.currentTarget.querySelectorAll(selector)];
    const index = buttons.indexOf(event.target);
    const next = {
        ArrowLeft: (index + buttons.length - 1) % buttons.length,
        ArrowRight: (index + 1) % buttons.length,
        Home: 0,
        End: buttons.length - 1,
        ArrowUp: index - 1,
        ArrowDown: index + 1,
    }[event.key];

    if (index >= 0 && buttons[next]) {
        event.preventDefault();
        buttons[next].focus();
    }
}

/** Header for the main session list or family explorer index. */
export function SessionListHeader({ explorer, scopeTitle, sessionsLoaded, count, canStart }) {
    return html`
        ${
            explorer
                ? html`<header class="family-head">
            <button
                class="button"
                aria-label="Back from session index"
                onClick=${() => (routeUnder() ? goBack() : navigate(null, { replace: true }))}
            >
                <${Icon} name="back" size=${16} /> Back
            </button>
            <p>${Number(explorer.scope) ? "Linked sessions" : "Session index"}</p>
            <h1 class="family-heading" tabindex="-1">${scopeTitle}</h1>
        </header>`
                : html`<div class="sessions-head">
            <span class="sessions-summary">
                <span class="sessions-name" data-part="session-list-title">Sessions</span>
                <${SessionCount} count=${sessionsLoaded ? count : undefined} />
            </span>
            ${
                canStart &&
                html`<button
                    class="new-button"
                    aria-label="New session"
                    title="New session (Alt+N)"
                    onClick=${() => openSheet({ type: "cwd", mode: "new", fromList: true })}
                >
                    <${Icon} name="plus" size=${14} />
                    <span>New</span>
                </button>`
            }
        </div>`
        }
    `;
}

/** Search input, launcher trigger, and extension filter buttons. */
export function SessionSearchBar({ explorer, query, setQuery, list, searching, filters }) {
    return html`
        <label class=${`search ${query ? "filled" : ""}`} data-part="session-search">
            <${Icon} name="search" size=${14} />
            <input
                data-family-open="search"
                placeholder=${explorer && Number(explorer.scope) ? "Search this family" : "Session title or folder…"}
                title="Search titles, folders, models and other session details, not messages"
                aria-label=${explorer && Number(explorer.scope) ? "Search this family" : "Search sessions"}
                value=${query}
                onInput=${(event) => setQuery(event.currentTarget.value)}
                onKeyDown=${(event) => {
                    if (event.isComposing) {
                        return;
                    }

                    if (event.key === "ArrowDown") {
                        const first = list.current?.querySelector(VISIBLE_SESSION);

                        if (first) {
                            event.preventDefault();
                            first.focus();
                        }

                        return;
                    }

                    if (event.key === "Enter") {
                        event.preventDefault();
                        const first = list.current?.querySelector(VISIBLE_SESSION);

                        if (explorer) {
                            first?.focus();
                        } else if (searching && first) {
                            first.click();
                        } else {
                            first?.focus();
                        }

                        return;
                    }

                    if (event.key !== "Escape" || query === "") {
                        return;
                    }

                    // Taken: this Esc clears the search, not the selection.
                    event.preventDefault();
                    setQuery("");
                }}
            />
            ${
                query
                    ? html`<button
                        class="search-clear"
                        aria-label="Clear"
                        onClick=${() => setQuery("")}
                    >
                        <${Icon} name="close" size=${13} />
                    </button>`
                    : html`<span
                            class="search-keys"
                            title="Launcher"
                            aria-hidden="true"
                            onClick=${(event) => {
                                event.preventDefault();
                                store.set({ launcher: true, drawer: false });
                            }}
                        >
                            ${APPLE ? "⌘K" : "Ctrl K"}
                        </span>
                        <button
                            class="search-launcher"
                            title="Launcher"
                            aria-label="Open the launcher"
                            onClick=${(event) => {
                                event.preventDefault();
                                store.set({ launcher: true, drawer: false });
                            }}
                        >
                            <${Icon} name="command" size=${14} />
                        </button>`
            }
            ${filters.map(
                (filter) => html`<button
                    key=${filter.key}
                    class=${`search-filter badge-host ${filter.on ? "on" : ""}`}
                    data-part="session-filter"
                    data-state=${filter.on ? "on" : "off"}
                    title=${[filter.title, filter.badge].filter(Boolean).join(", ")}
                    aria-label=${[filter.title, filter.badge, filter.on ? "on" : ""].filter(Boolean).join(", ")}
                    onClick=${(event) => {
                        event.preventDefault();
                        filter.run();
                    }}
                >
                    <${Icon} path=${filter.iconPath} size=${14} />
                    ${filter.badge !== "" && html`<span class="badge">${filter.badge}</span>`}
                </button>`,
            )}
        </label>
    `;
}

/** View tabs for the session list, or filter/sort controls and count for the family explorer. */
export function SessionTabsBar({
    explorer,
    filter,
    setFilter,
    sort,
    setSort,
    turnPage,
    shown,
    at,
    moveFocus,
    tabs,
    tab,
    setTab,
    needCount,
    steers,
}) {
    return html`
        ${
            explorer
                ? html`<div class="family-filters">
            <select aria-label="Filter sessions" value=${filter} onChange=${(e) => {
                explorer.filter = e.currentTarget.value;
                setFilter(explorer.filter);
                turnPage(0);
            }}>
                ${[
                    ["all", "Not archived"],
                    ["attention", "Needs attention"],
                    ["working", "Working"],
                    ["pinned", "Pinned"],
                    ["archived", "Archived"],
                ].map(([value, label]) => html`<option value=${value}>${label}</option>`)}
            </select>
            <select aria-label="Order sessions" value=${sort} onChange=${(e) => {
                explorer.sort = e.currentTarget.value;
                setSort(explorer.sort);
                turnPage(0);
            }}>
                ${
                    explorer.scope === "attention" &&
                    html`<option value="priority">Priority order</option>`
                }
                <option value="new">Newest first</option><option value="old">Oldest first</option>
            </select>
        </div>
        <div class="family-range" role="status">
            ${
                shown.length
                    ? at * PAGE_SIZE +
                      1 +
                      "–" +
                      Math.min(shown.length, (at + 1) * PAGE_SIZE) +
                      " of " +
                      shown.length.toLocaleString()
                    : "0 results"
            }
        </div>`
                : html`<div
            class="session-tabs"
            data-part="session-tabs"
            role="tablist"
            aria-label="Session views"
            onKeyDown=${moveFocus}
            ref=${tabs}
        >
            ${TABS.map(
                ([key, label, icon]) => html`<button
                    key=${key}
                    role="tab"
                    data-part="session-tab"
                    data-tab=${key}
                    aria-selected=${tab === key}
                    aria-label=${
                        key === "priority" && needCount > 0
                            ? `Priority, ${needCount} ${needCount === 1 ? "needs" : "need"} ${steers ? "you" : "attention"}`
                            : label
                    }
                    title=${key === "priority" && needCount > 0 ? `${label} (${needCount})` : label}
                    class=${tab === key ? "on" : ""}
                    onClick=${() => setTab(key)}
                >
                    <${Icon} name=${icon} size=${14} />
                    ${key !== "archived" && html`<span class="tab-label">${label}</span>`}
                    ${
                        key === "priority" &&
                        needCount > 0 &&
                        html`<span
                            class="tab-count"
                            data-part="session-tab-count"
                            data-short=${needCount > 99 ? "99+" : undefined}
                            aria-hidden="true"
                        >
                            <span>${needCount}</span>
                        </span>`
                    }
                </button>`,
            )}
            <${TabMarker} tabs=${tabs} at=${`${tab}:${needCount}`} />
        </div>`
        }
    `;
}

/** Empty-state notice with contextual Find or New session actions. */
export function SessionEmptyState({
    sessionsLoaded,
    shown,
    explorer,
    searching,
    kept,
    archived,
    canFind,
    query,
    needle,
    canStart,
}) {
    return html`
            ${
                sessionsLoaded &&
                shown.length === 0 &&
                html`<div class="sessions-empty">
                    <p>
                        ${
                            explorer
                                ? "No sessions match this view."
                                : searching
                                  ? "No matching sessions. Try a title or folder."
                                  : kept !== null
                                    ? "No sessions match the filters."
                                    : archived
                                      ? "No archived sessions."
                                      : "No sessions yet."
                        }${explorer && searching && " Message text isn’t searched."}
                    </p>
                    ${
                        searching &&
                        (explorer || !store.state.family) &&
                        html`<p>Use a session’s Menu → Find for messages.</p>`
                    }
                    ${
                        searching &&
                        canFind &&
                        html`<button
                            class="button"
                            title="Search the open session’s messages for these words"
                            onClick=${() => openSheet({ type: "find", query })}
                        >
                            Find in this session
                        </button>`
                    }
                    ${
                        !explorer &&
                        kept === null &&
                        !archived &&
                        !needle &&
                        canStart &&
                        html`<button
                            type="button"
                            class="button primary"
                            onClick=${() => openSheet({ type: "cwd", mode: "new", fromList: true })}
                        >
                            <${Icon} name="plus" size=${15} /> New session
                        </button>`
                    }
                </div>`
            }
    `;
}

/** Pagination footer for the family explorer. */
export function SessionPager({ explorer, last, at, turnPage }) {
    return html`
        ${
            explorer &&
            last > 0 &&
            html`<footer class="family-pager">
            <span>Page ${at + 1} of ${last + 1}</span>
            <button
                class="button"
                aria-label="Previous page"
                aria-disabled=${at === 0}
                onClick=${() => turnPage(at - 1)}
            >
                <${Icon} name="back" size=${16} />
            </button>
            <button
                class="button"
                aria-label="Next page"
                aria-disabled=${at === last}
                onClick=${() => turnPage(at + 1)}
            >
                <${Icon} name="chevron" size=${16} />
            </button>
        </footer>`
        }
    `;
}

/** Sticky multi-selection action bar at the bottom of the session list. */
export function SessionSelectBar({
    chosen,
    archiveChosen,
    restoring,
    canPinChosen,
    pinChosen,
    allPinned,
    unreadChosen,
    markReadChosen,
    extActions,
    clearSelection,
}) {
    return html`
        ${
            chosen.length > 0 &&
            html`<div class="select-bar" role="group" aria-label="Selected sessions">
                <span class="select-count">
                    <b>${chosen.length}</b>
                    <span class="select-word"> selected</span>
                </span>
                ${
                    canSteer() &&
                    html`<button class="button" onClick=${archiveChosen}>
                        ${restoring ? "Unarchive" : "Archive"}
                    </button>`
                }
                ${
                    canPinChosen &&
                    html`<button class="button" onClick=${pinChosen}>
                        ${allPinned ? "Unpin" : "Pin"}
                    </button>`
                }
                ${
                    unreadChosen.length > 0 &&
                    html`<button class="button" onClick=${markReadChosen}>Mark read</button>`
                }
                ${extActions.map(
                    (action) => html`<button
                        key=${action.key}
                        class="button"
                        title=${`${action.title} (${action.module})`}
                        onClick=${() => {
                            clearSelection();
                            action.run(chosen);
                        }}
                    >
                        ${action.label}
                    </button>`,
                )}
                <button
                    class="select-clear"
                    title="Clear the selection (Esc)"
                    aria-label="Clear the selection"
                    onClick=${clearSelection}
                >
                    <${Icon} name="close" size=${14} />
                </button>
            </div>`
        }
    `;
}
