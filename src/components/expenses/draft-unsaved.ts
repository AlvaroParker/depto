"use client";

import { useCallback, useSyncExternalStore } from "react";
import {
	carryExtras,
	carryLaterEdits,
	changedFields,
	compareRevisions,
	type DraftEdit,
	hasUnsentReceipt,
	confirmedPayments,
	isLeftOut,
	losesUnusedReceipt,
	mergeDrafts,
	storedContent,
} from "@/components/expenses/draft-content";
import {
	decisionIds,
	type PaymentDecision,
	pendingDecisions,
} from "@/components/expenses/draft-payments";
import type {
	FormExtras,
	InvalidAmounts,
	UnusedReceipt,
} from "@/components/expenses/expense-fields";
import { householdRequestHeaders } from "@/lib/api/household-header";
import { useUnsavedChanges } from "@/lib/hooks/use-unsaved-changes";
import type { ExpenseDraft, ExpenseDraftContent } from "@/lib/types/expense-draft";
import type { Participant } from "@/lib/types/participant";

/** The reviewed membership is valid only while returning to the same cached page.
 * A fresh page supplies current membership. Keep names for any unsaved shares. */
export interface DraftRoster {
	page: Participant[];
	members: (Participant & { active?: boolean })[];
	people: Participant[];
}

interface UnsavedDraft {
	/** A reopened form can share a version and an edit ID with the form that closed. */
	editor?: symbol;
	/** The stored version these edits were written on. */
	base: ExpenseDraft;
	/** A conflict already shown in this tab can be newer than the cached page on Forward. */
	conflict?: ExpenseDraft;
	content: ExpenseDraftContent;
	extras?: FormExtras;
	roster?: DraftRoster;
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
function withoutOverlap(
	{ base, content, extras, unanswered, roster }: UnsavedDraft,
	stored: ExpenseDraft,
) {
	const theirs = storedContent(stored);
	const { mine, local, overlapping } = compareRevisions(
		base,
		content,
		stored,
		unanswered,
		decisionIds(extras?.reviewedPayments ?? []),
		roster?.people,
	);
	return overlapping.length === 0 ? mergeDrafts(local, theirs, mine) : null;
}

/** An acknowledgement settles only the choices that went with that request. */
function acknowledgedExtras({ extras }: UnsavedDraft, confirmed?: PaymentDecision[]) {
	return (
		extras && {
			...extras,
			reviewedPayments: pendingDecisions(extras.reviewedPayments, confirmed),
		}
	);
}

/** How to open the form for a stored draft, with any edits left behind on it. */
export function recoverUnsaved(stored: ExpenseDraft): {
	base: ExpenseDraft;
	roster?: DraftRoster;
	conflict?: ExpenseDraft;
	content?: ExpenseDraftContent;
	extras?: FormExtras;
	invalidAmounts?: InvalidAmounts;
	unanswered?: DraftEdit;
	recovered?: boolean;
} {
	const kept = readUnsaved(stored.id);
	if (!kept) return { base: stored };
	const { conflict, ...unsaved } = kept;
	if (conflict && conflict.version > stored.version) stored = conflict;
	const confirmed = unsaved.unanswered?.from ?? unsaved.base;
	// An edit reversed after a lost response still needs saving against its committed version.
	const decisions = confirmedPayments(stored, unsaved.unanswered);
	if (decisions)
		return {
			base: stored,
			content: unsaved.content,
			extras: acknowledgedExtras(unsaved, decisions),
			roster: unsaved.roster,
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
	// Another receipt would take the place of the lines waiting here, so the person decides.
	if (!content || losesUnusedReceipt(unsaved.extras, content, storedContent(confirmed)))
		return { ...unsaved, conflict: stored, recovered: true };
	const extras = carryExtras(unsaved.extras, unsaved.content, content, [
		...(unsaved.roster?.people ?? unsaved.base.participants),
		...stored.participants,
	]);
	const pending =
		extras?.reviewedPayments.length ||
		hasUnsentReceipt(extras) ||
		Object.keys(changedFields(content, storedContent(stored))).length > 0;
	return pending
		? { base: stored, content, extras, roster: unsaved.roster, recovered: true }
		: { base: stored };
}

/** A save that finishes after leaving the form only leaves behind what was written after it. */
export function settleUnsaved(
	editor: symbol,
	sent: ExpenseDraftContent,
	stored: ExpenseDraft,
	/** A file-only write doesn't acknowledge any content decisions. */
	confirmed?: PaymentDecision[],
	/** The lines someone agreed to leave out of that save. */
	leftOut?: UnusedReceipt,
): void {
	const unsaved = readUnsaved(stored.id);
	if (unsaved?.editor !== editor) return;
	const content = carryLaterEdits(sent, unsaved.content, storedContent(stored));
	const carried = carryExtras(acknowledgedExtras(unsaved, confirmed), unsaved.content, content, [
		...(unsaved.roster?.people ?? unsaved.base.participants),
		...stored.participants,
	]);
	const extras =
		carried && isLeftOut(carried, leftOut) ? { ...carried, unusedReceipt: undefined } : carried;
	if (
		!unsaved.invalidAmounts &&
		!extras?.reviewedPayments.length &&
		!hasUnsentReceipt(extras) &&
		Object.keys(changedFields(content, storedContent(stored))).length === 0
	)
		forgetUnsaved(stored.id);
	else
		keepUnsaved({
			base: stored,
			content,
			extras,
			invalidAmounts: unsaved.invalidAmounts,
			roster: unsaved.roster,
		});
}

export function useLeaveGuard({
	draftId,
	saving,
	unsaved,
}: {
	draftId: string;
	saving: boolean;
	unsaved: boolean;
}) {
	const discard = useCallback(() => forgetUnsaved(draftId), [draftId]);
	useUnsavedChanges(unsaved, saving, discard);
}
