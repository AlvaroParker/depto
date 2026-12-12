import { useEffect } from "react";

const LEAVE_MESSAGE = "Tienes cambios sin guardar. ¿Quieres salir y perderlos?";

/** Asks before leaving the page while there is unsaved work, by any link or by closing the tab. */
export function useUnsavedChanges(dirty: boolean) {
	useEffect(() => {
		if (!dirty) return;
		const warn = (event: BeforeUnloadEvent) => event.preventDefault();
		// Links inside the app never reach `beforeunload`, so they ask before leaving.
		const confirmLeaving = (event: MouseEvent) => {
			const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
			const opensElsewhere =
				link?.getAttribute("target") === "_blank" ||
				event.button !== 0 ||
				event.ctrlKey ||
				event.metaKey ||
				event.shiftKey;
			if (!link || opensElsewhere) return;
			if (window.confirm(LEAVE_MESSAGE)) return;
			event.preventDefault();
			event.stopPropagation();
		};
		window.addEventListener("beforeunload", warn);
		window.addEventListener("click", confirmLeaving, true);
		return () => {
			window.removeEventListener("beforeunload", warn);
			window.removeEventListener("click", confirmLeaving, true);
		};
	}, [dirty]);
	/** For buttons that leave the page by themselves. */
	return () => !dirty || window.confirm(LEAVE_MESSAGE);
}
