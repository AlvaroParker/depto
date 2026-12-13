"use client";

import { createContext, type MouseEvent, type RefObject, useContext, useRef } from "react";

// An answer can replace a whole dialog under the same finger, even when the
// browser reports two single clicks. Share the last tap only within a workflow.
type Tap = Pick<MouseEvent, "clientX" | "clientY" | "timeStamp">;
export const ReviewTaps = createContext<RefObject<Tap | null> | null>(null);

export function useConfirmationGesture() {
	const own = useRef<Tap | null>(null);
	const lastTap = useContext(ReviewTaps) ?? own;

	function remember({ detail, clientX, clientY, timeStamp }: MouseEvent) {
		if (detail > 0) lastTap.current = { clientX, clientY, timeStamp };
	}

	function reset() {
		lastTap.current = null;
	}

	function repeatedTap({ timeStamp, clientX, clientY }: MouseEvent) {
		const previous = lastTap.current;
		return (
			previous &&
			timeStamp - previous.timeStamp < 500 &&
			Math.hypot(clientX - previous.clientX, clientY - previous.clientY) < 22
		);
	}

	function onPointerDown(event: MouseEvent) {
		if (repeatedTap(event)) event.preventDefault();
	}

	function accept(event: MouseEvent) {
		// Keyboard and assistive activation have no pointer click count.
		if (event.detail === 0) return true;
		const repeat = event.detail > 1 || repeatedTap(event);
		remember(event);
		return !repeat;
	}

	return { accept, lastTap, onPointerDown, remember, reset };
}
