/** Lightweight typed event emitter with snapshot iteration and isolated listener errors. */

export class Emitter<T = void> {
    readonly #listeners = new Set<(value: T) => void>();
    readonly #onError?: (error: unknown) => void;

    constructor(onError?: (error: unknown) => void) {
        this.#onError = onError;
    }

    get size(): number {
        return this.#listeners.size;
    }

    subscribe(listener: (value: T) => void): () => void {
        this.#listeners.add(listener);

        return () => {
            this.#listeners.delete(listener);
        };
    }

    emit(value: T): void {
        for (const listener of [...this.#listeners]) {
            try {
                listener(value);
            } catch (error) {
                this.#onError?.(error);
            }
        }
    }

    clear(): void {
        this.#listeners.clear();
    }
}
