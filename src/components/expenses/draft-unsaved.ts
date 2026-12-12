"use client";

import { useEffect, useSyncExternalStore } from "react";
import {
	carryLaterEdits,
	changedFields,
	compareRevisions,
	type DraftEdit,
	holdsEdit,
	mergeDrafts,
	storedContent,
} from "@/components/expenses/draft-content";
import type { InvalidAmounts } from "@/components/expenses/expense-fields";
import { householdRequestHeaders } from "@/lib/api/household-header";
import type { ExpenseDraft, ExpenseDraftContent } from "@/lib/types/expense-draft";
import type { Participant } from "@/lib/types/participant";

interface UnsavedDraft {
	/** A reopened form can share a version and an edit ID with the form that closed. */
	editor?: symbol;
	/** The stored version these edits were written on. */
	base: ExpenseDraft;
	content: ExpenseDraftContent;
	knownPeople?: Participant[];
	invalidAmounts?: InvalidAmounts;
	unanswered?: DraftEdit;
}

/**
 * Edits that outlive the form, for a Back or Forward gesture the browser does not let a page stop.
 *
 * They stay in this tab's memory and never reach browser storage. Reloading, closing the tab, or
 * signing out, which loads a new page, erases them. The key keeps them from another account or
 * household. Only effects and event handlers write here, so nothing is ever kept on the server.
 */
const unsavedDrafts = new Map<string, UnsavedDraft>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** A Back gesture can take the editor offscreen without dropping its pending changes. */
export function useUnsavedDraft(draftId: string) {
	return useSyncExternalStore(
		subscribe,
		() => Boolean(readUnsaved(draftId)),
		() => false,
	);
}

const unsavedKey = (draftId: string) => JSON.stringify([householdRequestHeaders(), draftId]);

function readUnsaved(draftId: string): UnsavedDraft | undefined {
	return unsavedDrafts.get(unsavedKey(draftId));
}

export function keepUnsaved(unsaved: UnsavedDraft): void {
	const key = unsavedKey(unsaved.base.id);
	const added = !unsavedDrafts.has(key);
	unsavedDrafts.set(key, unsaved);
	if (added) for (const listener of listeners) listener();
}

export function forgetUnsaved(draftId: string): void {
	if (unsavedDrafts.delete(unsavedKey(draftId))) for (const listener of listeners) listener();
}

/** Nothing to ask: what was written here is either untouched by the newer version or already in it. */
function withoutOverlap({ base, content, unanswered }: UnsavedDraft, stored: ExpenseDraft) {
	const theirs = storedContent(stored);
	const { mine, overlapping } = compareRevisions(base, content, stored, unanswered);
	return overlapping.length === 0 ? mergeDrafts(content, theirs, mine) : null;
}

/** How to open the form for a stored draft, with any edits left behind on it. */
export function recoverUnsaved(stored: ExpenseDraft): {
	base: ExpenseDraft;
	knownPeople?: Participant[];
	conflict?: ExpenseDraft;
	content?: ExpenseDraftContent;
	invalidAmounts?: InvalidAmounts;
	unanswered?: DraftEdit;
	recovered?: boolean;
} {
	const unsaved = readUnsaved(stored.id);
	if (!unsaved) return { base: stored };
	const confirmed = unsaved.unanswered?.from ?? unsaved.base;
	// An edit reversed after a lost response still needs saving against its committed version.
	if (holdsEdit(stored, unsaved.unanswered))
		return {
			base: stored,
			content: unsaved.content,
			knownPeople: unsaved.knownPeople,
			invalidAmounts: unsaved.invalidAmounts,
			recovered: true,
		};
	// A private edit must not silently move to a shared audience on Back or Forward.
	if (stored.version > confirmed.version && stored.visibility !== confirmed.visibility)
		return { ...unsaved, conflict: stored, recovered: true };
	// Going forward can show an older copy of the page than the one these edits were written on.
	// Unreadable amounts must be corrected before comparing versions. The next save
	// still carries the original version, so a concurrent edit will require review.
	if (unsaved.invalidAmounts || confirmed.version >= stored.version)
		return { ...unsaved, recovered: true };
	const content = withoutOverlap(unsaved, stored);
	if (!content) return { ...unsaved, conflict: stored, recovered: true };
	const pending = Object.keys(changedFields(content, storedContent(stored))).length > 0;
	return pending
		? { base: stored, content, knownPeople: unsaved.knownPeople, recovered: true }
		: { base: stored };
}

/** A save that finishes after leaving the form only leaves behind what was written after it. */
export function settleUnsaved(
	editor: symbol,
	sent: ExpenseDraftContent,
	stored: ExpenseDraft,
): void {
	const unsaved = readUnsaved(stored.id);
	if (unsaved?.editor !== editor) return;
	const content = carryLaterEdits(sent, unsaved.content, storedContent(stored));
	if (
		!unsaved.invalidAmounts &&
		Object.keys(changedFields(content, storedContent(stored))).length === 0
	)
		forgetUnsaved(stored.id);
	else
		keepUnsaved({
			base: stored,
			content,
			invalidAmounts: unsaved.invalidAmounts,
			knownPeople: unsaved.knownPeople,
		});
}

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
 * Asks before leaving with unsaved edits.
 *
 * The browser decides whether a page may stop Back and Forward: it needs a recent interaction, so
 * pressing Back twice always works. When it cannot be stopped, the edits stay in memory instead.
 */
export function useLeaveGuard({
	draftId,
	saving,
	unsaved,
}: {
	draftId: string;
	saving: boolean;
	unsaved: boolean;
}) {
	useEffect(() => {
		if (!unsaved && !saving) return;
		const warn = (event: BeforeUnloadEvent) => event.preventDefault();
		window.addEventListener("beforeunload", warn);
		return () => window.removeEventListener("beforeunload", warn);
	}, [saving, unsaved]);

	useEffect(() => {
		if (!unsaved) return;
		function confirmLeaving(event: Event) {
			if (window.confirm("Tienes cambios sin guardar. ¿Quieres salir y perderlos?")) {
				forgetUnsaved(draftId);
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
			if (navigationType !== "traverse" || !cancelable || !destination.sameDocument) return;
			if (leavesPage(destination.url)) confirmLeaving(event);
		}
		const { navigation } = window as Window & { navigation?: EventTarget };
		window.addEventListener("click", onClick, true);
		navigation?.addEventListener("navigate", onNavigate);
		return () => {
			window.removeEventListener("click", onClick, true);
			navigation?.removeEventListener("navigate", onNavigate);
		};
	}, [draftId, unsaved]);
}
