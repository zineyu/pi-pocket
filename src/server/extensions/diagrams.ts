/** Mermaid diagrams and inline math render with local browser libraries. */
import type { ExtensionWeb, PocketHost } from "../extension-host/host.ts";

export default function (_host: PocketHost, web: ExtensionWeb): void {
    web.client("diagrams");
}
