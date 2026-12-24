"use client";

import { type FocusEvent, useEffect, useEffectEvent, useRef, useState } from "react";
import { useUnsavedChanges } from "@/lib/hooks/use-unsaved-changes";

/**
 * Keeps what someone typed in a dialog until they choose to lose it. Escape, the backdrop, and the
 * close and cancel buttons ask first. Nothing closes the dialog while a request is running, so its
 * answer is never missed.
 */
export function useDialogGuard({
	onClose,
	open,
	pending,
}: {
	onClose: () => void;
	open: boolean;
	pending: boolean;
}) {
	const [confirming, setConfirming] = useState(false);
	const [dirty, setDirty] = useState(false);
	const content = useRef<HTMLDivElement>(null);
	const lastField = useRef<HTMLElement>(null);
	useUnsavedChanges(open && dirty, pending);

	function discard() {
		setConfirming(false);
		setDirty(false);
		onClose();
	}

	function dismiss() {
		if (pending) return;
		if (dirty) setConfirming(true);
		else discard();
	}

	function resume() {
		setConfirming(false);
		// The fields accept focus again only after the next render.
		setTimeout(() => lastField.current?.focus());
	}

	const onEscape = useEffectEvent(() => (confirming ? resume() : dismiss()));
	const onForcedClose = useEffectEvent((dialog: HTMLDialogElement) => {
		if (dialog.open) return;
		dialog.showModal();
		dismiss();
	});
	useEffect(() => {
		const dialog = content.current?.closest("dialog");
		if (!open || !dialog) return;
		// Cancelling the key itself keeps the browser from closing the dialog on a second Escape.
		function onKeyDown(event: KeyboardEvent) {
			if (event.key !== "Escape" || event.isComposing) return;
			event.preventDefault();
			onEscape();
		}
		// A phone's Back gesture can still close it without asking. The edits are kept, so ask then.
		const onNativeClose = () => onForcedClose(dialog);
		dialog.addEventListener("keydown", onKeyDown);
		dialog.addEventListener("close", onNativeClose);
		return () => {
			dialog.removeEventListener("keydown", onKeyDown);
			dialog.removeEventListener("close", onNativeClose);
		};
	}, [open]);

	return {
		confirming,
		/** Goes on the element that wraps everything inside the dialog. */
		contentProps: {
			onChange: () => setDirty(true),
			onFocus: ({ target }: FocusEvent<HTMLElement>) => {
				if (target.matches("input, select")) lastField.current = target;
			},
			ref: content,
		},
		discard,
		dismiss,
		resume,
	};
}

export type DialogGuard = ReturnType<typeof useDialogGuard>;
