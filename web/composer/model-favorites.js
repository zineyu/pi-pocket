// Model favorites belong to this person in this browser, independently of subagent permissions.
import { personStorage } from "../core/person-storage.js";
import { deviceStorage } from "../core/storage.js";
import { store } from "../core/store.js";

const FAV_KEY = "modelFavorites";
const legacyKey = () => `pocket.modelFavorites.${store.state.me?.id ?? ""}`;

export function favoriteModels() {
    const saved =
        personStorage.getJson(FAV_KEY, null, Array.isArray) ??
        deviceStorage.getJson(legacyKey(), [], Array.isArray);

    return saved.filter((spec) => typeof spec === "string");
}

export function setModelFavorite(spec, starred) {
    const favorites = new Set(favoriteModels());

    if (starred) {
        favorites.add(spec);
    } else {
        favorites.delete(spec);
    }

    personStorage.setJson(FAV_KEY, favorites.size > 0 ? [...favorites] : null);
    deviceStorage.remove(legacyKey());
    store.set({});
}
