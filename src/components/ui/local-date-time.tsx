"use client";

import { useSyncExternalStore } from "react";

const subscribe = () => () => undefined;

function format(value: string, timeZone?: string): string {
	return new Intl.DateTimeFormat("es-CL", {
		dateStyle: "medium",
		hourCycle: "h23",
		timeStyle: "short",
		timeZone,
	}).format(new Date(value));
}

/** Shows a moment in the reader's time zone. The server does not know it and assumes Chile's. */
export function LocalDateTime({ value }: { value: string }) {
	const text = useSyncExternalStore(
		subscribe,
		() => format(value),
		() => format(value, "America/Santiago"),
	);
	return <time dateTime={value}>{text}</time>;
}
