import type { ConversationId } from "@earendil-works/pi-durable";

/**
 * No project key (an absolute path or a `scheme://` address) has this form, so a server from before session lessons
 * reads one as another project's and uses it nowhere, not everywhere.
 */
export const SESSION_KEY = "pocket-session:";

export const sessionKey = (root: ConversationId | number) => `${SESSION_KEY}${String(root)}`;
