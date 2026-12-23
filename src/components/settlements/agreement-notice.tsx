"use client";

import { CheckCircle2, Info } from "lucide-react";
import { useEffect, useRef } from "react";
import { cn } from "@/lib/util/cn";

/** What the person just did, read from the agreement as it is now. */
export function AgreementNotice({
	informational = false,
	message,
}: {
	informational?: boolean;
	message: string;
}) {
	const ref = useRef<HTMLParagraphElement>(null);
	const Icon = informational ? Info : CheckCircle2;

	// The answer may have removed the button that started it, so the focus moves here.
	// Opening this address again must not repeat the message.
	useEffect(() => {
		ref.current?.focus({ preventScroll: true });
		ref.current?.scrollIntoView({ block: "nearest" });
		window.history.replaceState(null, "", window.location.pathname);
	}, []);

	return (
		<p
			className={cn(
				"mt-5 flex items-start gap-2 rounded-2xl border px-4 py-3 leading-5 outline-none",
				informational
					? "border-line bg-paper text-ink"
					: "border-positive/20 bg-positive/8 text-positive-strong",
			)}
			ref={ref}
			role="status"
			tabIndex={-1}
		>
			<Icon aria-hidden className="mt-0.5 shrink-0" size={16} /> {message}
		</p>
	);
}
