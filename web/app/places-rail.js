// Destinations of the labeled rail. The place slot supplies the same actions as All places.
import { schedulesAvailable } from "../composer/commands.js";
import { useChanges } from "../transcript/diff.js";
import { extensionRailItems } from "../ext-host/extension-ui.js";
import { filesAvailable } from "../panels/files-panel.js";
import { PeeksRailButton } from "../sessions/peeks.js";
import { pipAvailable, PipRailButton } from "../pip/index.js";
import { PinButton } from "../sessions/rail-pins.js";
import { prefetchRunning } from "../sessions/running-fetch.js";
import { subagentTotals, toggleBoard, workCounts, workWords } from "../sessions/sessions.js";
import { menuGroup, menuRow, MenuFrame } from "./menu.js";
import { slotItems } from "../core/slots.js";
import { closeSheet, openSheet, signOut, store } from "../core/store.js";
import { html } from "../core/ui.js";

// Boards and extension pages replace the conversation but leave its view in the store.
const sessionShown = () => {
    const { board, page, view, missing } = store.state;

    return !board && !page && !missing && Boolean(view.conversation);
};

const sheetRow = (label, icon, type, hint) =>
    menuRow(label, () => openSheet({ type }), { icon, hint, next: true });

const menuSection = (label, icon, section) =>
    menuRow(label, () => openSheet({ type: "menu", section }), { icon, next: true });

const PIN_ROW = "pinnable-row";

const pinnable = (id, label, row, onPointerDown = undefined) => html`<div
    key=${id}
    class=${PIN_ROW}
    onPointerDown=${onPointerDown}
>
    ${row}
    <${PinButton} id=${id} label=${label} />
</div>`;

function group(title, rows) {
    return menuGroup(
        title,
        [rows]
            .flat(Infinity)
            .filter(Boolean)
            .map((row) =>
                row.props?.class === PIN_ROW
                    ? row
                    : html`<div key=${row.key} class=${PIN_ROW}>
                          ${row}
                          <span class="rail-pin-spacer" aria-hidden="true"></span>
                      </div>`,
            ),
    );
}

function Activity() {
    const { sessions, board } = store.state;
    const work = workWords(workCounts(sessions));
    const agents = subagentTotals(sessions);
    const failed = agents.failed - agents.dealt;
    const summary = [
        agents.working && `${agents.working} working`,
        agents.waiting && `${agents.waiting} waiting for approval`,
        failed > 0 && `${failed} failed`,
    ]
        .filter(Boolean)
        .join(" · ");

    const select = (which) => {
        closeSheet();
        toggleBoard(which);
    };

    return [
        group("Across sessions", [
            pinnable(
                "core:running",
                "Running now",
                menuRow("Running now", () => select("running"), {
                    icon: "pulse",
                    hint: work || null,
                    next: true,
                }),
                () => board !== "running" && prefetchRunning().catch(() => undefined),
            ),
            pinnable(
                "core:subagents",
                "Subagents",
                menuRow("Subagents", () => select("subagents"), {
                    icon: "fork",
                    hint: summary,
                    next: true,
                }),
            ),
        ]),
        sessionShown() &&
            group("This session", [
                sheetRow("Background", "terminal", "background"),
                schedulesAvailable() && sheetRow("Scheduled messages", "clock", "schedules"),
            ]),
    ];
}

const quick = new Set(["core:files", "core:browser", "core:artifacts"]);

function ToolGroups({ changes = null }) {
    const conversation = sessionShown();
    const places = conversation ? slotItems("places", { changes }) : [];
    const rail = extensionRailItems();
    const visible = new Set(places.map(({ id }) => id));
    const rows = (show) =>
        places
            .filter(({ id }) => show(id))
            .map(({ id, node }) => {
                const buttons = rail.filter(({ panelPlace }) => panelPlace === id);

                return buttons.length
                    ? buttons.map((button) => pinnable(button.id, button.title, button.node))
                    : html`<div key=${id} class="tool-place-row">${node}</div>`;
            });

    const touch = matchMedia("(pointer: coarse)").matches;
    const showPip = pipAvailable();
    const showPeeks = store.state.server?.peeks === true;

    return [
        conversation && group("Session results", [rows((id) => id === "core:changes")]),
        conversation &&
            group("Session panels", [
                rows((id) => quick.has(id) || id.startsWith("ext:")),
                menuSection("All places", "grid", "all"),
            ]),
        group("Application", [
            touch &&
                menuRow(
                    "Launcher",
                    () => {
                        closeSheet();
                        store.set({ launcher: true });
                    },
                    { icon: "command" },
                ),
            pinnable("core:extensions", "Extensions", sheetRow("Extensions", "grid", "extensions")),
        ]),
        group("Across sessions", [
            pinnable(
                "core:all-artifacts",
                "All artifacts",
                sheetRow("All artifacts", "artifact", "all-artifacts"),
            ),
            showPip && pinnable("core:pip", "PiP", html`<${PipRailButton} />`),
            showPeeks && pinnable("core:peeks", "Peek tiles", html`<${PeeksRailButton} />`),
            rail
                .filter(({ panelPlace }) => !visible.has(panelPlace))
                .map((button) => pinnable(button.id, button.title, button.node)),
        ]),
    ];
}

// No changes request goes out for a viewer or a remote workspace.
function ToolsWithChanges() {
    const { changes } = useChanges();

    return html`<${ToolGroups} changes=${changes} />`;
}

function Tools() {
    return sessionShown() && filesAvailable()
        ? html`<${ToolsWithChanges} />`
        : html`<${ToolGroups} />`;
}

function Account() {
    const { me } = store.state;

    return [
        menuGroup("Your account", [
            sheetRow("Your name", "users", "name", me?.name),
            sheetRow("Notifications", "unread", "notifications"),
            menuRow("Sign out", signOut, { icon: "logout" }),
        ]),
        menuGroup("Preferences", [
            sheetRow("Appearance", "palette", "appearance"),
            menuSection("App settings", "sliders", "settings"),
        ]),
    ];
}

const sections = {
    activity: ["Activity", Activity],
    tools: ["Tools", Tools],
    account: ["Account", Account],
};

export function RailPage({ type }) {
    const [title, Body] = sections[type];

    return html`<${MenuFrame} title=${title}><${Body} /><//>`;
}
