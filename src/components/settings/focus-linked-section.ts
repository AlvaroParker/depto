/** A link from another page can arrive before the requested settings section has rendered. */
export function focusLinkedSection(section: HTMLElement | null) {
	if (!section || window.location.hash !== `#${section.id}`) return;
	section.focus({ preventScroll: true });
	section.scrollIntoView({ block: "start", behavior: "instant" });
}
