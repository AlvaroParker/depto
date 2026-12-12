"use client";

import { useSyncExternalStore } from "react";

function subscribe(onChange: () => void) {
	window.addEventListener("hashchange", onChange);
	return () => window.removeEventListener("hashchange", onChange);
}

/** The secret of an emailed link, read from the URL fragment. Null until the browser takes over. */
export function useLinkToken(): string | null {
	return useSyncExternalStore(
		subscribe,
		() => window.location.hash.slice(1),
		() => null,
	);
}
