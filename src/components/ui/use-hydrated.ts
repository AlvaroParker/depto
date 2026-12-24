"use client";

import { useSyncExternalStore } from "react";

const subscribe = () => () => undefined;

/** Controls needing a client handler stay disabled while the server HTML is on screen. */
export function useHydrated() {
	return useSyncExternalStore(
		subscribe,
		() => true,
		() => false,
	);
}
