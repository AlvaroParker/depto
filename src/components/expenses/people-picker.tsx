"use client";

import { Check } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { Participant } from "@/lib/types/participant";
import { cn } from "@/lib/util/cn";

const GAP = 6;
const MARGIN = 12;

interface PeoplePickerProps {
	anchor: HTMLElement;
	/** Who shares a line that names nobody in particular. */
	defaultNames: string;
	/** The chosen lines do not share the same people yet. */
	mixed: boolean;
	/** Closes without changing anything. */
	onCancel: () => void;
	/** `undefined` goes back to the people the whole expense is divided between. */
	onConfirm: (participantIds: string[] | undefined) => void;
	participants: Participant[];
	title: string;
	value: string[] | undefined;
	/** The part of the window where the anchor can be seen, between whatever is fixed over the page. */
	visibleArea: () => { bottom: number; top: number };
}

/**
 * Floats over the page next to its button, so opening it never moves the receipt. Nothing changes
 * until the choice is confirmed.
 */
export function PeoplePicker({
	anchor,
	defaultNames,
	mixed,
	onCancel,
	onConfirm,
	participants,
	title,
	value,
	visibleArea,
}: PeoplePickerProps) {
	const id = useId();
	const panel = useRef<HTMLDivElement>(null);
	const [choice, setChoice] = useState<{ people: string[] | undefined } | null>(null);
	const undecided = mixed && !choice;
	const people = choice ? choice.people : value;
	const everyone = !undecided && people === undefined;

	useLayoutEffect(() => {
		const element = panel.current;
		if (!element) return;
		// The top layer escapes the sticky toolbars and any clipped ancestor.
		element.showPopover?.();
		const place = () => {
			const button = anchor.getBoundingClientRect();
			const { clientHeight, clientWidth } = document.documentElement;
			const width = element.offsetWidth;
			const height = element.offsetHeight;
			const below = button.bottom + GAP;
			const fitsBelow = below + height <= clientHeight - MARGIN;
			const top = fitsBelow ? below : button.top - GAP - height;
			element.style.top = `${Math.max(MARGIN, Math.min(top, clientHeight - height - MARGIN))}px`;
			element.style.left = `${Math.max(MARGIN, Math.min(button.right - width, clientWidth - width - MARGIN))}px`;
		};
		place();
		element.querySelector<HTMLElement>("input:checked, input")?.focus({ preventScroll: true });
		window.addEventListener("resize", place);
		window.addEventListener("scroll", place, true);
		return () => {
			window.removeEventListener("resize", place);
			window.removeEventListener("scroll", place, true);
		};
	}, [anchor]);

	useEffect(() => {
		const closeFromOutside = (event: PointerEvent) => {
			const target = event.target as Node;
			// The button that opened it closes it by itself.
			if (!panel.current?.contains(target) && !anchor.contains(target)) onCancel();
		};
		// Without its button in sight, nothing says which lines this is about.
		const closeWhenHidden = (event: Event) => {
			if (panel.current?.contains(event.target as Node)) return;
			const { bottom, top } = anchor.getBoundingClientRect();
			const area = visibleArea();
			if (bottom <= area.top || top >= area.bottom) onCancel();
		};
		document.addEventListener("pointerdown", closeFromOutside);
		window.addEventListener("scroll", closeWhenHidden, true);
		return () => {
			document.removeEventListener("pointerdown", closeFromOutside);
			window.removeEventListener("scroll", closeWhenHidden, true);
		};
	}, [anchor, onCancel, visibleArea]);

	function toggle(participantId: string, selected: boolean) {
		const current = undecided ? [] : (people ?? []);
		const next = selected
			? [...current, participantId]
			: current.filter((chosen) => chosen !== participantId);
		setChoice({ people: next.length > 0 ? next : undefined });
	}

	function confirm() {
		if (choice) onConfirm(choice.people);
		else onCancel();
	}

	const rowStyle =
		"has-focus-visible:outline-accent relative flex min-h-11 cursor-pointer items-center gap-3 rounded-xl px-3 py-2 text-sm transition-colors has-focus-visible:outline-2";
	const mark = (selected: boolean, round: boolean) => (
		<span
			className={cn(
				"grid size-5 shrink-0 place-items-center border",
				round ? "rounded-full" : "rounded-md",
				selected ? "border-accent bg-accent text-accent-foreground" : "border-line-strong bg-paper",
			)}
		>
			{selected ? <Check aria-hidden size={13} strokeWidth={3} /> : null}
		</span>
	);

	return (
		<div
			aria-labelledby={`${id}-title`}
			className="border-line-strong bg-paper text-ink shadow-card fixed inset-auto z-50 m-0 flex max-h-[min(26rem,calc(100dvh-1.5rem))] w-[min(20rem,calc(100vw-1.5rem))] flex-col rounded-2xl border p-2"
			onKeyDown={(event) => {
				if (event.key === "Escape" || event.key === "Enter") {
					event.preventDefault();
					event.stopPropagation();
					if (event.key === "Enter") confirm();
					else onCancel();
				}
				if (event.key !== "Tab") return;
				// Leaving by accident would lose the choice, so Tab goes around.
				const controls = panel.current?.querySelectorAll<HTMLElement>("input, button");
				if (!controls) return;
				const first = controls[0];
				const last = controls[controls.length - 1];
				if (document.activeElement !== (event.shiftKey ? first : last)) return;
				event.preventDefault();
				(event.shiftKey ? last : first).focus();
			}}
			popover="manual"
			ref={panel}
			role="dialog"
		>
			<p
				className="px-3 pt-2 pb-1 text-sm font-semibold [overflow-wrap:anywhere]"
				id={`${id}-title`}
			>
				{title}
			</p>
			<div className="min-h-0 overflow-y-auto overscroll-contain">
				<label className={cn(rowStyle, everyone ? "bg-accent/8" : "hover:bg-ink/4")}>
					<input
						checked={everyone}
						className="absolute inset-0 cursor-pointer opacity-0"
						onChange={() => setChoice({ people: undefined })}
						type="radio"
					/>
					{mark(everyone, true)}
					<span className="min-w-0">
						<span className="block font-medium">Todos</span>
						<span className="text-ink-muted block text-xs [overflow-wrap:anywhere]">
							{defaultNames}
						</span>
					</span>
				</label>
				<p className="text-ink-muted px-3 pt-2 pb-1 text-xs">
					{mixed ? "Ahora tienen personas distintas. Elige para todas:" : "O solo para:"}
				</p>
				{participants.map((participant) => {
					const selected = !undecided && Boolean(people?.includes(participant.id));
					return (
						<label
							className={cn(rowStyle, selected ? "bg-accent/8" : "hover:bg-ink/4")}
							key={participant.id}
						>
							<input
								checked={selected}
								className="absolute inset-0 cursor-pointer opacity-0"
								onChange={(event) => toggle(participant.id, event.target.checked)}
								type="checkbox"
							/>
							{mark(selected, false)}
							<span className="min-w-0 font-medium [overflow-wrap:anywhere]">
								{participant.name}
							</span>
						</label>
					);
				})}
			</div>
			<Button className="mt-2 w-full" onClick={confirm} variant="secondary">
				Listo
			</Button>
		</div>
	);
}
