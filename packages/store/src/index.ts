// Package entry: observable state primitives that do not depend on React.

export type { Notify, Source, Store, StoreOptions } from "./create-store.ts";
export { createStore } from "./create-store.ts";
export type { Actions, BoundActions, ViewStore } from "./define-store.ts";
export { defineStore } from "./define-store.ts";
export { shallowEqual } from "./shallow-equal.ts";
