"use client";

import type { ReactNode } from "react";

/** Keep the first line of an expanded breakdown above the mobile navigation. */
export function PlanDisclosure({
	children,
	section,
	open = false,
}: {
	children: ReactNode;
	section: string;
	open?: boolean;
}) {
	return (
		<details
			data-statement={section}
			open={open}
			onToggle={({ currentTarget }) => {
				const summary = currentTarget.querySelector("summary");
				if (currentTarget.open && summary?.matches(":focus")) {
					summary.scrollIntoView({ block: "nearest", behavior: "instant" });
				}
			}}
		>
			{children}
		</details>
	);
}
