import { MessageBlockSchema, type MessageBlock } from "@pi-pocket/shared";

export function blockToPlainText(block: MessageBlock): string {
    switch (block.type) {
        case "text":
            return block.text;
        case "thinking":
            return `[thinking]\n${block.thinking}`;
        case "image":
            return "[image attachment]";
        case "toolCall":
            return `[tool call ${block.name}] ${block.argumentsError ?? JSON.stringify(block.arguments)}`;
        case "toolResult": {
            const content = block.content
                .map((part) => (part.type === "text" ? part.text : "[image]"))
                .join("\n");

            return `[tool result ${block.toolName}${block.isError ? " error" : ""}]\n${content}`;
        }
    }
}

export function blocksToPlainText(blocks: readonly MessageBlock[]): string {
    return blocks.map(blockToPlainText).join("\n");
}

export function parseMessageBlocks(contentJson: string): MessageBlock[] {
    try {
        const parsed: unknown = JSON.parse(contentJson);
        const result = MessageBlockSchema.array().safeParse(parsed);

        return result.success ? result.data : [];
    } catch {
        return [];
    }
}

export function messageContentToPlainText(contentJson: string): string {
    const blocks = parseMessageBlocks(contentJson);

    if (blocks.length === 0) {
        return contentJson;
    }

    return blocksToPlainText(blocks);
}
