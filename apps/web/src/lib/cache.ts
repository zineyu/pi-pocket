import type { QueryClient } from "@tanstack/solid-query";
import type { Bootstrap, Session } from "@pi-pocket/shared";
import { queryKeys } from "./query-keys";

export function upsertSession(queryClient: QueryClient, session: Session, seq?: number): void {
    queryClient.setQueryData<Bootstrap>(queryKeys.bootstrap(), (previous) => {
        if (!previous) {
            return previous;
        }

        const exists = previous.sessions.some((candidate) => candidate.id === session.id);

        return {
            ...previous,
            ...(seq === undefined ? {} : { latestSeq: seq }),
            sessions: exists
                ? previous.sessions.map((candidate) =>
                      candidate.id === session.id ? session : candidate,
                  )
                : [session, ...previous.sessions],
        };
    });
}

export function removeSession(queryClient: QueryClient, sessionId: string, seq?: number): void {
    queryClient.setQueryData<Bootstrap>(queryKeys.bootstrap(), (previous) => {
        if (!previous) {
            return previous;
        }

        return {
            ...previous,
            ...(seq === undefined ? {} : { latestSeq: seq }),
            sessions: previous.sessions.filter((candidate) => candidate.id !== sessionId),
        };
    });
}
