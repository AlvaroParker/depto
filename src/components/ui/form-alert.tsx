import type { ReactNode } from "react";

/** A failure that belongs to the whole form instead of one field. */
export function FormAlert({ children }: { children: ReactNode }) {
	return (
		<p
			className="border-danger/20 bg-danger/8 text-danger rounded-xl border px-4 py-3 text-sm"
			role="alert"
		>
			{children}
		</p>
	);
}
