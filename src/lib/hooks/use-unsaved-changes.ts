"use client";

import { useEffect, useRef } from "react";

const LEAVE_MESSAGE = "Tienes cambios sin guardar. ¿Quieres salir y perderlos?";

/** The part of the Navigation API used here. TypeScript does not describe it yet. */
interface NavigateEvent extends Event {
	destination: { sameDocument: boolean; url: string };
	navigationType: string;
}

/** Another page of this app. A different site loads a new document, where `beforeunload` asks. */
function leavesPage(url: string): boolean {
	const { origin, pathname } = new URL(url, window.location.href);
	return origin === window.location.origin && pathname !== window.location.pathname;
}

/**
 * Guard links, Back/Forward and closing the tab. Browsers can make a history gesture
 * non-cancelable, so the draft editor also keeps the latest edits in memory.
 */
export function useUnsavedChanges(unsaved: boolean, saving = false, onDiscard?: () => void) {
	const confirmedBack = useRef(false);
	useEffect(() => {
		if (!unsaved && !saving) return;
		function warn(event: BeforeUnloadEvent) {
			if (!confirmedBack.current) event.preventDefault();
			confirmedBack.current = false;
		}
		window.addEventListener("beforeunload", warn);
		return () => window.removeEventListener("beforeunload", warn);
	}, [saving, unsaved]);

	useEffect(() => {
		if (!unsaved) return;
		function confirmLeaving(event: Event) {
			if (window.confirm(LEAVE_MESSAGE)) {
				onDiscard?.();
				return;
			}
			event.preventDefault();
			event.stopPropagation();
		}
		// Links inside the app never reach `beforeunload`.
		function onClick(event: MouseEvent) {
			const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
			const opensElsewhere =
				link?.getAttribute("target") === "_blank" ||
				event.button !== 0 ||
				event.ctrlKey ||
				event.metaKey ||
				event.shiftKey;
			if (link && !opensElsewhere && leavesPage((link as HTMLAnchorElement).href))
				confirmLeaving(event);
		}
		function onNavigate(event: Event) {
			const { cancelable, destination, navigationType } = event as NavigateEvent;
			// `beforeunload` already asks when Back loads another document.
			if (navigationType !== "traverse" || !destination.sameDocument) return;
			if (confirmedBack.current || !cancelable) {
				confirmedBack.current = false;
				return;
			}
			if (leavesPage(destination.url)) confirmLeaving(event);
		}
		const { navigation } = window as Window & { navigation?: EventTarget };
		window.addEventListener("click", onClick, true);
		navigation?.addEventListener("navigate", onNavigate);
		return () => {
			window.removeEventListener("click", onClick, true);
			navigation?.removeEventListener("navigate", onNavigate);
		};
	}, [onDiscard, unsaved]);

	// A Cancel button also uses Back. Ask once, even if the browser then fires navigate.
	return () => {
		if (!unsaved) return true;
		if (!window.confirm(LEAVE_MESSAGE)) return false;
		confirmedBack.current = true;
		return true;
	};
}
