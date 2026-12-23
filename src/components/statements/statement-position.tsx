"use client";

import {
	createContext,
	type MouseEvent,
	type ReactNode,
	type RefObject,
	useContext,
	useLayoutEffect,
	useRef,
} from "react";

interface Position {
	entry: string;
	sections: string[];
	section: string;
	href: string;
	line?: string;
}

const ReadingPosition = createContext<RefObject<Position | null> | null>(null);

/** The account and household own the last followed link. Only a random marker goes in history. */
export function StatementPositionScope({ children }: { children: ReactNode }) {
	const position = useRef<Position | null>(null);
	return <ReadingPosition.Provider value={position}>{children}</ReadingPosition.Provider>;
}

/** Back from an expense or payment should return to the explanation the member was reading. */
export function StatementContents({
	children,
	label = "Detalle del estado de cuenta",
}: {
	children: ReactNode;
	label?: string;
}) {
	const positionRef = useContext(ReadingPosition);
	const root = useRef<HTMLDivElement>(null);

	function remember(event: MouseEvent<HTMLDivElement>) {
		if (
			!positionRef ||
			event.button ||
			event.metaKey ||
			event.ctrlKey ||
			event.altKey ||
			event.shiftKey
		)
			return;
		const link = event.target instanceof Element ? event.target.closest("a") : null;
		const section = link?.closest<HTMLDetailsElement>("details[data-statement]");
		if (!link || !section) return;
		const open = event.currentTarget.querySelectorAll<HTMLElement>("[data-statement][open]");
		const entry = crypto.randomUUID();
		positionRef.current = {
			entry,
			sections: Array.from(open, (element) => element.dataset.statement!),
			section: section.dataset.statement!,
			href: link.href,
			line: link.dataset.statementLine,
		};
		history.replaceState({ ...history.state, statementEntry: entry }, "");
	}

	useLayoutEffect(() => {
		const saved = positionRef?.current;
		if (!saved || history.state?.statementEntry !== saved.entry) return;
		const sections = root.current!.querySelectorAll<HTMLDetailsElement>("details[data-statement]");
		let target: HTMLElement | null = null;
		for (const section of sections) {
			const key = section.dataset.statement!;
			if (saved.sections.includes(key)) section.open = true;
			if (saved.section !== key) continue;
			// A transfer may appear under several purchases. The original allocation
			// can move or disappear after a correction, even if another URL matches.
			const link = Array.from(section.querySelectorAll("a")).find(
				(a) => a.href === saved.href && a.dataset.statementLine === saved.line,
			);
			// A correction can remove this entry while the user is away.
			target = link ?? section.querySelector("summary");
		}
		// Releasing the last allocation can leave only the explanation of unused money.
		target ??=
			root.current!.querySelector<HTMLElement>(`[data-statement-heading="${saved.section}"]`) ??
			root.current!;
		target.focus({ preventScroll: true });
		// Back restores a pixel offset after mounting. A resize or a change in the
		// list can put this line outside the viewport at that offset.
		const frame = requestAnimationFrame(() => {
			if (target && document.activeElement === target)
				target.scrollIntoView({
					block: target === root.current ? "start" : "nearest",
					behavior: "instant",
				});
		});
		return () => cancelAnimationFrame(frame);
	}, [positionRef]);

	return (
		<div aria-label={label} onClickCapture={remember} ref={root} role="group" tabIndex={-1}>
			{children}
		</div>
	);
}
