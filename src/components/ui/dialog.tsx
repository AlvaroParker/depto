"use client";

import { X } from "lucide-react";
import {
	type KeyboardEvent,
	type ReactNode,
	type RefObject,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { Button } from "@/components/ui/button";

const focusableSelector = [
	"a[href]",
	"button:not([disabled])",
	'input:not([disabled]):not([type="hidden"])',
	"select:not([disabled])",
	"textarea:not([disabled])",
	"summary",
	'[contenteditable="true"]',
	'[tabindex]:not([tabindex="-1"])',
].join(",");

function focusFallback(preferred?: RefObject<HTMLElement | null>): void {
	const target = preferred?.current;
	const fallback =
		(target?.isConnected ? target : null) ??
		document.querySelector<HTMLElement>('[role="status"]:not(:empty)') ??
		document.querySelector<HTMLElement>("main h1, h1");
	if (!fallback) return;
	const addedTabIndex = !fallback.hasAttribute("tabindex");
	if (addedTabIndex) fallback.tabIndex = -1;
	fallback.focus();
	if (!addedTabIndex) return;
	if (document.activeElement !== fallback) {
		fallback.removeAttribute("tabindex");
		return;
	}
	fallback.addEventListener("blur", () => fallback.removeAttribute("tabindex"), { once: true });
}

interface DialogProps {
	children: ReactNode;
	description?: string;
	onClose: () => void;
	open: boolean;
	/** Preferred destination when the action removes the button that opened this dialog. */
	fallbackFocus?: RefObject<HTMLElement | null>;
	/** Let keyboard users read long reviews before tabbing to the decisions at the end. */
	scrollableReview?: boolean;
	title: string;
}

export function Dialog({
	children,
	description,
	fallbackFocus,
	onClose,
	open,
	scrollableReview = false,
	title,
}: DialogProps) {
	const dialogRef = useRef<HTMLDialogElement>(null);
	const headingRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	// A review can receive End on its close button as soon as showModal focuses it.
	// Keep the scrolling region in place before the first ResizeObserver delivery.
	const [pinHeading, setPinHeading] = useState(scrollableReview);
	const returnFocusRef = useRef<HTMLElement | null>(null);
	const titleId = useId();
	const descriptionId = useId();

	function keepFocusInside(event: KeyboardEvent<HTMLDialogElement>) {
		const content = contentRef.current;
		if (
			scrollableReview &&
			pinHeading &&
			content &&
			event.target instanceof HTMLElement &&
			event.target.hasAttribute("data-dialog-close") &&
			!event.metaKey &&
			!event.ctrlKey &&
			!event.altKey &&
			!event.shiftKey
		) {
			// The close button sits outside the scrolling region when the heading is pinned.
			const page = content.clientHeight * 0.9;
			const scrollTo = {
				End: content.scrollHeight,
				Home: 0,
				PageDown: content.scrollTop + page,
				PageUp: content.scrollTop - page,
			};
			if (Object.hasOwn(scrollTo, event.key)) {
				event.preventDefault();
				content.scrollTop = scrollTo[event.key as keyof typeof scrollTo];
				return;
			}
		}
		if (event.key !== "Tab") return;
		const focusableElements = Array.from(
			event.currentTarget.querySelectorAll<HTMLElement>(focusableSelector),
		).filter(
			(element) =>
				element.getAttribute("aria-hidden") !== "true" && element.getClientRects().length > 0,
		);
		const first = focusableElements[0];
		const last = focusableElements.at(-1);
		if (!first || !last) return;

		if (event.shiftKey && document.activeElement === first) {
			event.preventDefault();
			last.focus();
		} else if (!event.shiftKey && document.activeElement === last) {
			event.preventDefault();
			first.focus();
		}
	}

	useEffect(() => {
		const dialog = dialogRef.current;
		if (!dialog || !open) return;

		const activeElement = document.activeElement;
		if (activeElement instanceof HTMLElement && !dialog.contains(activeElement)) {
			returnFocusRef.current = activeElement;
		}

		if (!dialog.open) {
			if (typeof dialog.showModal === "function") dialog.showModal();
			else dialog.setAttribute("open", "");
		}

		const previousBodyOverflow = document.body.style.overflow;
		document.body.style.overflow = "hidden";
		const first =
			dialog.querySelector<HTMLElement>("[data-dialog-initial-focus]") ??
			dialog.querySelector<HTMLElement>("[data-dialog-close]");
		first?.focus();

		// With large text or a long recipient, let the heading scroll away instead of
		// shrinking the form to a sliver. Recheck when the content or viewport changes.
		const heading = headingRef.current;
		const observer =
			heading && typeof ResizeObserver !== "undefined"
				? new ResizeObserver(() => setPinHeading(heading.offsetHeight < dialog.clientHeight / 2))
				: null;
		if (heading) observer?.observe(heading);
		observer?.observe(dialog);

		return () => {
			observer?.disconnect();
			if (dialog.open) {
				if (typeof dialog.close === "function") dialog.close();
				else dialog.removeAttribute("open");
			}
			document.body.style.overflow = previousBodyOverflow;
			if (returnFocusRef.current?.isConnected) returnFocusRef.current.focus();
			else focusFallback(fallbackFocus);
		};
	}, [fallbackFocus, open]);

	return (
		<dialog
			aria-describedby={description ? descriptionId : undefined}
			aria-labelledby={titleId}
			aria-modal="true"
			className="backdrop:bg-ink/45 fixed inset-0 z-50 m-0 h-dvh max-h-dvh w-screen max-w-none overflow-hidden border-0 bg-transparent p-0 text-inherit backdrop:backdrop-blur-[2px]"
			onCancel={(event) => {
				event.preventDefault();
				onClose();
			}}
			onKeyDown={keepFocusInside}
			ref={dialogRef}
		>
			{open ? (
				<div
					className="flex h-full min-h-0 items-end justify-center pt-[env(safe-area-inset-top)] sm:items-center sm:p-6"
					onMouseDown={(event) => event.currentTarget === event.target && onClose()}
				>
					<div
						className={`animate-rise border-line bg-paper flex max-h-full w-full min-w-0 flex-col overscroll-contain rounded-t-3xl border shadow-2xl sm:max-h-[calc(100dvh-3rem)] sm:max-w-lg sm:rounded-3xl ${pinHeading ? "overflow-clip" : "overflow-y-auto"}`}
					>
						<div
							ref={headingRef}
							className="flex shrink-0 items-start justify-between gap-4 px-5 pt-5 pb-4 sm:px-6 sm:pt-6"
						>
							<div className="min-w-0">
								<h2
									className="font-display text-ink text-2xl font-semibold [overflow-wrap:anywhere]"
									id={titleId}
								>
									{title}
								</h2>
								{description ? (
									<p
										className="text-ink-muted mt-1 text-sm [overflow-wrap:anywhere]"
										id={descriptionId}
									>
										{description}
									</p>
								) : null}
							</div>
							<Button
								aria-label="Cerrar"
								className="-mt-2 -mr-2 size-11 shrink-0 p-0"
								data-dialog-close
								onClick={onClose}
								variant="ghost"
							>
								<X aria-hidden size={20} />
							</Button>
						</div>
						<div
							aria-labelledby={scrollableReview ? titleId : undefined}
							className={`focus-visible:outline-accent px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] focus-visible:outline-2 focus-visible:-outline-offset-2 sm:px-6 sm:pb-6 ${pinHeading ? "min-h-0 overflow-y-auto overscroll-contain" : "shrink-0"}`}
							ref={contentRef}
							role={scrollableReview ? "region" : undefined}
							tabIndex={scrollableReview ? 0 : undefined}
						>
							{children}
						</div>
					</div>
				</div>
			) : null}
		</dialog>
	);
}
