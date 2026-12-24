import { QueryClientProvider } from "@tanstack/solid-query";
import { render } from "solid-js/web";
import { App } from "./App";
import { queryClient } from "./lib/query";
import "./styles/app.css";

const root = document.getElementById("root");

if (!root) {
    throw new Error("Missing #root mount element");
}

render(
    () => (
        <QueryClientProvider client={queryClient}>
            <App />
        </QueryClientProvider>
    ),
    root,
);
