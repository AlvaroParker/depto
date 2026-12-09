"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

const CHANNEL_NAME = "depto-household";

/**
 * Choosing a household in one tab changes the remembered household for the whole browser. Other
 * tabs refresh to follow it, so their layout and their writes never name different households.
 */
export function HouseholdTabSync({ householdId }: { householdId: string }) {
	const router = useRouter();

	useEffect(() => {
		if (typeof BroadcastChannel === "undefined") return;
		const channel = new BroadcastChannel(CHANNEL_NAME);
		channel.onmessage = (event: MessageEvent<unknown>) => {
			if (typeof event.data === "string" && event.data !== householdId) router.refresh();
		};
		channel.postMessage(householdId);
		return () => channel.close();
	}, [householdId, router]);

	return null;
}
