"use client";

import { useRouter } from "next/navigation";
import { type ReactNode, useEffect, useState } from "react";

const CHANNEL_NAME = "depto-household";

function openChannel() {
	try {
		return new BroadcastChannel(CHANNEL_NAME);
	} catch {
		return null;
	}
}

/** Sign-in can lead straight to an invitation or OAuth consent, outside this layout. */
export function announceSessionChange(session: "signed-in" | "signed-out") {
	const channel = openChannel();
	channel?.postMessage({ session });
	channel?.close();
}

/** Household selection and sign-in are shared by all tabs in this browser. */
export function HouseholdTabSync({
	accountId,
	householdId,
	children,
}: {
	accountId: string;
	householdId: string | null;
	children: ReactNode;
}) {
	const router = useRouter();
	const [destination, setDestination] = useState<"/" | "/login" | null>(null);

	useEffect(() => {
		if (destination) {
			// Unmount the previous account and its files before waiting for a new page.
			window.location.replace(destination);
			return;
		}
		const restored = (event: PageTransitionEvent) => {
			if (event.persisted) router.refresh();
		};
		window.addEventListener("pageshow", restored);
		const channel = openChannel();
		if (!channel) {
			const refresh = () => router.refresh();
			window.addEventListener("focus", refresh);
			return () => {
				window.removeEventListener("focus", refresh);
				window.removeEventListener("pageshow", restored);
			};
		}
		channel.onmessage = ({ data }: MessageEvent<unknown>) => {
			if (typeof data === "string" && data !== householdId) router.refresh();
			if (typeof data !== "object" || !data) return;
			if ("session" in data) {
				if (data.session === "signed-out") setDestination("/login");
				if (data.session === "signed-in") setDestination("/");
			} else if (
				"accountId" in data &&
				typeof data.accountId === "string" &&
				data.accountId !== accountId
			)
				setDestination("/");
		};
		// Existing tabs understand the household string. A different account can belong
		// to the very same household, or have no household selected yet.
		channel.postMessage({ accountId });
		if (householdId) channel.postMessage(householdId);
		return () => {
			channel.close();
			window.removeEventListener("pageshow", restored);
		};
	}, [accountId, destination, householdId, router]);

	return destination ? (
		<main className="p-6">
			<p role="status">
				La sesión cambió en otra pestaña.{" "}
				<a className="underline" href={destination}>
					Continuar
				</a>
			</p>
		</main>
	) : (
		children
	);
}
