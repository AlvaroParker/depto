"use client";

import { useRouter } from "next/navigation";
import {
	createContext,
	type ReactNode,
	useContext,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
	useTransition,
} from "react";

const CHANNEL_NAME = "depto-household";

type Identity = { accountId: string; householdId: string | null };
const MountedHousehold = createContext<Identity | null>(null);

/** Client navigation retains the shell and unanswered payments. If a membership ended
 * in another session, the server may select a different house for the next page. */
export function HouseholdMain({
	accountId,
	householdId,
	children,
	className,
}: Identity & {
	children: ReactNode;
	className: string;
}) {
	const mounted = useContext(MountedHousehold);
	const changed = mounted?.accountId !== accountId || mounted.householdId !== householdId;
	useEffect(() => {
		if (changed) window.location.reload();
	}, [changed]);
	return (
		<main className={className}>
			{changed ? <p role="status">Actualizando la casa…</p> : children}
		</main>
	);
}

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

/** Cover even an open dialog without interrupting its requests, review or selected files. */
function SessionCheck() {
	const ref = useRef<HTMLDialogElement>(null);
	useLayoutEffect(() => {
		const dialog = ref.current!;
		dialog.showModal();
		return () => dialog.close();
	}, []);

	return (
		<dialog
			aria-label="Comprobando la sesión"
			className="bg-paper text-ink backdrop:bg-paper fixed inset-0 m-auto p-6"
			onCancel={(event) => event.preventDefault()}
			ref={ref}
		>
			Comprobando la sesión…
		</dialog>
	);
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
	const [originalAccount] = useState(accountId);
	const [checking, startCheck] = useTransition();
	const [redirect, setDestination] = useState<"/" | "/login" | null>(null);
	// A refresh can identify the new person before the other tab announces its account.
	const destination = redirect ?? (originalAccount !== accountId ? "/" : null);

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
				// Hide the previous session while the server identifies the account. A
				// renewal in the same household keeps unsaved work, including selected files.
				if (data.session === "signed-in") startCheck(() => router.refresh());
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
		<>
			<MountedHousehold value={{ accountId, householdId }}>{children}</MountedHousehold>
			{checking ? <SessionCheck /> : null}
		</>
	);
}
