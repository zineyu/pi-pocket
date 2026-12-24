import { AppError } from "@pi-pocket/shared";

export function describeError(error: unknown): string {
    if (error instanceof AppError) {
        return error.message;
    }

    if (error instanceof Error) {
        return error.message;
    }

    return "Unexpected error";
}
