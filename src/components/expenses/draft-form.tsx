"use client";

import { LockKeyhole, Save, UsersRound } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { Err, Ok, type Result } from "ts-results";
import { DRAFT_CONFLICT_ID, DraftConflict } from "@/components/expenses/draft-conflict";
import {
	carryExtras,
	carryLaterEdits,
	changedFields,
	compareRevisions,
	type DraftEdit,
	submittedEdit,
	draftPatch,
	fieldValues,
	hasUnsentReceipt,
	confirmedPayments,
	isLeftOut,
	losesUnusedReceipt,
	sameField,
	sameReceipt,
	storedContent,
} from "@/components/expenses/draft-content";
import {
	decidePayments,
	decisionIds,
	type PaymentDecision,
	pendingDecisions,
} from "@/components/expenses/draft-payments";
import { DraftReceipt, firstControl } from "@/components/expenses/draft-receipt";
import { SavingLabel } from "@/components/expenses/draft-saving-label";
import {
	type DraftRoster,
	forgetUnsaved,
	keepUnsaved,
	recoverUnsaved,
	settleUnsaved,
	useLeaveGuard,
} from "@/components/expenses/draft-unsaved";
import {
	draftContentFromFields,
	ExpenseFields,
	type FormExtras,
	type InvalidAmounts,
	type UnusedReceipt,
	useExpenseFields,
	usePresetRoster,
} from "@/components/expenses/expense-fields";
import type { ReceiptEditorHandle } from "@/components/expenses/receipt-editor";
import { Button } from "@/components/ui/button";
import { useHydrated } from "@/components/ui/use-hydrated";
import { Field } from "@/components/ui/field";
import {
	draftReceiptUrl,
	removeDraftReceipt,
	saveDraft,
	uploadDraftReceipt,
} from "@/lib/api/expense-drafts";
import type { PresetCatalog } from "@/lib/split-presets";
import {
	type ExpenseDraft,
	type ExpenseDraftApiError,
	type ExpenseDraftContent,
	draftParticipantIds,
	expenseDraftPath,
} from "@/lib/types/expense-draft";
import type { ExpenseKind } from "@/lib/types/expense-kind";
import type { Participant } from "@/lib/types/participant";
import { receiptIdentityFields } from "@/lib/types/receipt-identity";
import { FORM_COLUMN } from "@/lib/const/layout";
import { amountsByPerson } from "@/lib/util/expense-shares";
import { formatMoney } from "@/lib/util/format";

interface DraftEditorProps {
	draft: ExpenseDraft;
	expenseKinds: ExpenseKind[];
	/** Current members. Former members the draft still names are added so they can be removed. */
	participants: Participant[];
	presets?: PresetCatalog | null;
}

interface LoadedDraft {
	/** The stored draft shown when this form opened. Discard restores its contents. */
	base: ExpenseDraft;
	roster?: DraftRoster;
	/** A newer stored draft whose changes clash with these edits. */
	conflict?: ExpenseDraft;
	/** Keep the submitted choice editable after a refusal or an interrupted save. */
	saveError?: ExpenseDraftApiError;
	/** What the form starts with, when it is not simply the stored draft. */
	content?: ExpenseDraftContent;
	extras?: FormExtras;
	/** The field someone was typing in when the form started again. */
	focusId?: string;
	invalidAmounts?: InvalidAmounts;
	unanswered?: DraftEdit;
	recovered?: boolean;
	status?: string;
}

/** Starts the form again whenever a different stored draft replaces the one being edited. */
export function DraftEditor({ draft, ...props }: DraftEditorProps) {
	const [{ loaded, revision }, setEditor] = useState<{ loaded: LoadedDraft; revision: number }>(
		() => ({ loaded: recoverUnsaved(draft), revision: 0 }),
	);
	return (
		<DraftForm
			draft={draft}
			key={revision}
			loaded={loaded}
			onReload={(next) =>
				setEditor((current) => ({ loaded: next, revision: current.revision + 1 }))
			}
			reloaded={revision > 0}
			{...props}
		/>
	);
}

/** A member leaving the house must not remove their share from a split already being edited. */
function draftRoster(
	page: Participant[],
	members: DraftRoster["members"],
	referenced: ExpenseDraft["participants"],
	content: ExpenseDraftContent,
	previous: Participant[] = [],
	unused?: UnusedReceipt,
) {
	const needed = new Set(draftParticipantIds(content));
	if (unused) for (const id of draftParticipantIds(unused)) needed.add(id);
	// Only rely on the cached name when neither the roster nor the latest
	// server response mentions this person. The draft can be newer than the page.
	const known = new Map<string, Participant & { active?: boolean }>();
	for (const person of previous) known.set(person.id, { ...person, active: false });
	for (const person of referenced) known.set(person.id, person);
	for (const person of members) known.set(person.id, person);
	const people = [...known.values()]
		.filter((person) => person.active !== false || needed.has(person.id))
		.sort((left, right) => left.sortOrder - right.sortOrder);
	return { page, members, referenced, people };
}

/** The draft was published, discarded, or is no longer shared, so saving again cannot work. */
function isClosed({ code }: ExpenseDraftApiError): boolean {
	return ["DRAFT_ALREADY_PUBLISHED", "DRAFT_DISCARDED", "DRAFT_NOT_FOUND"].includes(code ?? "");
}

function DraftForm({
	draft,
	expenseKinds,
	loaded,
	onReload: reload,
	participants: page,
	presets,
	reloaded,
}: DraftEditorProps & {
	loaded: LoadedDraft;
	onReload: (next: LoadedDraft) => void;
	reloaded: boolean;
}) {
	const router = useRouter();
	const hydrated = useHydrated();
	const [editor] = useState(() => Symbol());
	const [base, setBase] = useState(loaded.base);
	const [initial] = useState(() => loaded.content ?? storedContent(loaded.base));
	// A conflict or Forward can remount the form with the page from before Apply.
	const { participants, include } = usePresetRoster(
		loaded.roster?.page === page ? loaded.roster.members : page,
	);
	// Membership can change without changing the draft version. Refresh names and
	// membership on return without replacing the financial revision under edit.
	const referenced = draft.version >= base.version ? draft.participants : base.participants;
	const [roster, setRoster] = useState(() =>
		draftRoster(
			page,
			participants,
			referenced,
			initial,
			[...(loaded.roster?.people ?? []), ...base.participants],
			loaded.extras?.unusedReceipt,
		),
	);
	const { people } = roster;
	// Keep the comparison visible while its save is pending. Remember which
	// roster it arrived against, since Apply can refresh membership afterwards.
	const [comparison, setComparison] = useState(() =>
		loaded.conflict
			? { latest: loaded.conflict, edit: loaded.unanswered, members: participants }
			: null,
	);
	const conflict = comparison?.latest ?? null;
	const rosterAfterMerge = useCallback(
		(next: ExpenseDraft): DraftRoster => {
			// Keep the most recently reviewed membership when discarding edits.
			if (next === base || (next === comparison?.latest && comparison.members !== roster.members))
				return roster;
			const members = new Map(roster.members.map((person) => [person.id, person]));
			for (const person of next.participants) members.set(person.id, person);
			return { ...roster, members: [...members.values()] };
		},
		[base, comparison, roster],
	);
	/** What is never sent survives any choice about the stored draft: neither version has it. */
	function onReload(next: LoadedDraft, settled?: PaymentDecision[]) {
		const extras = carryExtras(
			latestExtras.current,
			latestContent.current,
			next.content ?? storedContent(next.base),
			[...people, ...next.base.participants],
		);
		if (extras) extras.reviewedPayments = pendingDecisions(extras.reviewedPayments, settled);
		reload({ extras, ...next, roster: rosterAfterMerge(next.base) });
	}
	const fields = useExpenseFields(
		{
			...fieldValues(initial),
			extras: loaded.extras,
			invalidAmounts: loaded.invalidAmounts,
			kindId: expenseKinds.some((kind) => kind.id === initial.kindId) ? initial.kindId! : "",
		},
		people,
	);
	const [merchantRut, setMerchantRut] = useState(initial.merchantRut ?? "");
	const [receiptType, setReceiptType] = useState(initial.receiptType ?? "");
	const [folio, setFolio] = useState(initial.folio ?? "");
	const rut = receiptIdentityFields.merchantRut.safeParse(merchantRut.trim() || null);
	const [unanswered, setUnanswered] = useState(loaded.unanswered);
	const [readingReceipt, setReadingReceipt] = useState(false);
	// A retry can confirm our own write before its follow-up request is interrupted.
	// Further writes and comparisons start there. Discard still restores the original choice.
	const confirmed = unanswered?.from ?? base;
	const stored = storedContent(confirmed);
	const written = draftContentFromFields(fields);
	const projected = {
		// A recovered choice can have different lines and split details from the stored version.
		...initial,
		// Products leave the manual split dormant. Preserve the last confirmed
		// amounts, including a cleared list, throughout successive saves.
		splitMode: stored.splitMode,
		shareAllocations: stored.shareAllocations,
		...written,
		merchantRut: merchantRut.trim() || null,
		receiptType: receiptType.trim() || null,
		folio: folio.trim() || null,
		// A category that was deleted looks empty here, but nobody chose to clear it.
		kindId: written.kindId ?? initial.kindId,
	} as ExpenseDraftContent;
	// Opening a manual split can hide conflicting entries, drop a former selection
	// or calculate a missing remainder. Never save that projection with an unrelated edit.
	const [unreviewed, setUnreviewed] = useState(() =>
		!initial.itemization &&
		initial.splitMode !== "equal" &&
		!sameField("shareAllocations", initial, projected)
			? projected
			: null,
	);
	const keepAmounts =
		unreviewed &&
		!fields.appliedPreset &&
		sameField("shareAllocations", initial, stored) &&
		!projected.itemization &&
		projected.splitMode === unreviewed.splitMode &&
		(projected.splitMode !== "open" ||
			projected.paidByParticipantId === unreviewed.paidByParticipantId) &&
		sameField("participantIds", projected, unreviewed) &&
		sameField("shareAllocations", projected, unreviewed);
	// A change to one amount must not discard another person's conflicting answers.
	const amountIssues =
		unreviewed && !fields.appliedPreset && !projected.itemization && projected.splitMode !== "equal"
			? [...amountsByPerson(initial)]
			: [];
	const conflicting = amountIssues.filter(
		([id, values]) =>
			values.length > 1 &&
			fields.participantIds.includes(id) &&
			!projected.shareAllocations.some((share) => share.participantId === id) &&
			!(fields.splitMode === "open" && fields.payerId === id),
	);
	const content = keepAmounts
		? { ...projected, shareAllocations: initial.shareAllocations }
		: {
				...projected,
				shareAllocations: [
					...projected.shareAllocations,
					...conflicting.flatMap(([participantId, values]) =>
						values.map((shareAmountMinor) => ({ participantId, shareAmountMinor })),
					),
				],
			};
	// PATCH replaces the entire list. Other edits can still be saved on their own.
	const mustResolve = conflicting.length > 0 && !sameField("shareAllocations", content, stored);
	// Read the selection with the previous roster before using a refreshed one. Otherwise
	// someone who left while this form was open would vanish from the manual amounts.
	if (participants !== roster.members || referenced !== roster.referenced)
		setRoster(
			draftRoster(page, participants, referenced, content, people, fields.extras.unusedReceipt),
		);
	const dirty =
		Boolean(conflict) ||
		Boolean(unanswered) ||
		fields.extras.reviewedPayments.length > 0 ||
		fields.hasAmountErrors ||
		Object.keys(changedFields(content, stored)).length > 0;
	/** Pasted text, and lines behind another split, are never saved, but leaving would lose them. */
	const hasUnsent = hasUnsentReceipt(fields.extras);

	const [errors, setErrors] = useState<Record<string, string[] | undefined>>(
		loaded.saveError?.errors ?? {},
	);
	const [failure, setFailure] = useState<ExpenseDraftApiError | null>(loaded.saveError ?? null);
	const [conflictNote, setConflictNote] = useState("");
	const [status, setStatus] = useState(loaded.status ?? "");
	const [laterEdits, setLaterEdits] = useState(false);
	type Action =
		"review" | "save" | { base: ExpenseDraft; content: ExpenseDraftContent; extras?: FormExtras };
	const [busy, setBusy] = useState<Action | null>(null);
	const receiptEditor = useRef<ReceiptEditorHandle>(null);
	const attachToDraft = useRef<(file: File) => void>(null);
	const [pending, startTransition] = useTransition();
	const merging = pending && typeof busy === "object" ? busy : null;
	const [receiptPending, setReceiptPending] = useState(false);
	const locked = pending || receiptPending;

	const statusRef = useRef<HTMLParagraphElement>(null);
	const failureRef = useRef<HTMLParagraphElement>(null);
	const mounted = useRef(true);
	const latestContent = useRef(content);
	const latestInvalid = useRef(fields.invalidAmounts);
	const latestExtras = useRef<FormExtras>(fields.extras);
	const { reviewedPayments } = fields.extras;
	const snapshot = JSON.stringify({
		content,
		extras: fields.extras,
		invalidAmounts: fields.invalidAmounts,
	});

	useLeaveGuard({
		draftId: base.id,
		saving: locked,
		unsaved: dirty || hasUnsent,
	});

	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);

	useEffect(() => {
		const current = JSON.parse(snapshot) as {
			content: ExpenseDraftContent;
			extras: FormExtras;
			invalidAmounts?: InvalidAmounts;
		};
		// Keep the original decisions so Back can recognize which ones a late reply confirms.
		current.extras.reviewedPayments = reviewedPayments;
		latestContent.current = current.content;
		latestInvalid.current = current.invalidAmounts;
		latestExtras.current = current.extras;
		if (!dirty && !hasUnsent) return forgetUnsaved(base.id);
		// During a merge the old fields are disabled. Only the submitted choice can
		// survive a navigation, including discarding a malformed amount.
		const kept = merging ?? { base, ...current };
		keepUnsaved({
			...kept,
			conflict: merging ? undefined : (conflict ?? undefined),
			editor,
			roster: merging ? rosterAfterMerge(merging.base) : roster,
			unanswered,
		});
	}, [
		base,
		conflict,
		dirty,
		editor,
		hasUnsent,
		roster,
		rosterAfterMerge,
		merging,
		reviewedPayments,
		snapshot,
		unanswered,
	]);

	// The review page links to the field that needs attention.
	useEffect(() => {
		// On a direct link the receipt picker is disabled until its handlers are ready.
		if (!hydrated) return;
		if (reloaded) {
			const focusId = loaded.conflict
				? DRAFT_CONFLICT_ID
				: (loaded.focusId ?? Object.keys(loaded.saveError?.errors ?? {})[0]);
			const typing = focusId ? document.getElementById(focusId) : null;
			(typing ?? failureRef.current ?? statusRef.current)?.focus({
				preventScroll: Boolean(loaded.focusId),
			});
			return;
		}
		const target = document.getElementById(window.location.hash.slice(1));
		if (!target || target.id === "itemization") return;
		const control = target.matches("input, select, textarea") ? target : firstControl(target);
		control?.focus({ preventScroll: true });
		target.scrollIntoView({ block: "center" });
	}, [hydrated, loaded.conflict, loaded.focusId, loaded.saveError, reloaded]);

	// Saving disables the button that started it, which would leave a keyboard user nowhere.
	useEffect(() => {
		if (pending || document.activeElement !== document.body) return;
		if (failure) failureRef.current?.focus();
		else if (status) statusRef.current?.focus({ preventScroll: true });
	}, [failure, pending, status]);

	function begin(next: Action) {
		setBusy(next);
		setErrors({});
		setFailure(null);
		setStatus("");
		setLaterEdits(false);
	}

	/** Keep the edit in the tab even if Back takes the form away before the response arrives. */
	function startEdit(
		from: ExpenseDraft,
		sent: ExpenseDraftContent,
		previous: DraftEdit | undefined,
		decisions = reviewedPayments,
	): DraftEdit {
		const edit = submittedEdit(from, sent, decisions, previous);
		setUnanswered(edit);
		return edit;
	}

	/**
	 * Only a write from this editor can authorize continuing on the next version. Equal values
	 * could be a collaborator's independent decision, including a payment mark we just undid.
	 */
	async function store(
		sent: ExpenseDraftContent,
		edit: DraftEdit,
		previous?: DraftEdit,
	): Promise<Result<ExpenseDraft, { error: ExpenseDraftApiError; unresolved?: DraftEdit }>> {
		const { from } = edit;
		const patch = draftPatch(sent, storedContent(from));
		// A conditional empty patch resolves a reversal even if the original request is still in flight.
		const result = await saveDraft(from.id, patch, from.version, edit.id);
		if (result.ok) {
			setUnanswered(undefined);
			return Ok(result.val.draft);
		}
		const error = result.val;
		const current = error.code === "DRAFT_VERSION_CONFLICT" ? error.draft : undefined;
		// After Back, the new editor may already have discarded this edit.
		// Only the active form may issue a follow-up write.
		const confirmed = current && confirmedPayments(current, edit);
		if (!current || !mounted.current || !confirmed) {
			// A refusal rules out this request, but an earlier attempt may have landed.
			const unresolved = current || error.errors || isClosed(error) ? previous : edit;
			setUnanswered(unresolved);
			return Err({ error, unresolved });
		}
		if (
			!pendingDecisions(edit.reviewedPayments, confirmed).length &&
			Object.keys(changedFields(sent, storedContent(current))).length === 0
		) {
			setUnanswered(undefined);
			return Ok(current);
		}
		const next = startEdit(current, sent, edit, edit.reviewedPayments);
		// Even a rejected follow-up must compare against the version we just confirmed.
		return store(sent, next, { ...next, fields: previous?.fields ?? edit.fields });
	}

	function fail(error: ExpenseDraftApiError, unresolved?: DraftEdit) {
		if (error.code !== "DRAFT_VERSION_CONFLICT" || !error.draft) {
			setErrors(error.errors ?? {});
			setFailure(error);
			return;
		}
		const { mine, overlapping } = compareRevisions(
			base,
			latestContent.current,
			error.draft,
			unresolved,
			decisionIds(latestExtras.current.reviewedPayments),
			people,
		);
		const asks =
			latestExtras.current.reviewedPayments.length > 0 ||
			mine.length > 0 ||
			overlapping.length > 0 ||
			losesUnusedReceipt(latestExtras.current, storedContent(error.draft), stored);
		if (!latestInvalid.current && !asks) {
			onReload({ base: error.draft, status: "Esos cambios ya estaban guardados." });
			router.refresh();
			return;
		}
		setConflictNote("");
		setComparison({ latest: error.draft, edit: unresolved, members: participants });
	}

	function acknowledge(saved: ExpenseDraft, decisions: PaymentDecision[]) {
		fields.draftSaved(decisions);
		if (!sameField("shareAllocations", initial, saved.content)) setUnreviewed(null);
		setUnanswered(undefined);
		setBase(saved);
	}

	function save(next: "review" | "save") {
		if (fields.focusAmountError() || locked || conflict || mustResolve || readingReceipt) return;
		if (fields.itemization && !receiptEditor.current?.check({ allowUnfinished: true })) return;
		// Reviewing leaves this page, and the pasted text with it. Saving alone keeps it here.
		if (!fields.confirmWithoutReceipt({ paste: next === "review" })) return;
		const { pastedText, unusedReceipt: leftOut } = fields.extras;
		/** Only the lines in the question. What was written while saving is still here. */
		function dropLeftOut() {
			if (!isLeftOut(latestExtras.current, leftOut)) return;
			latestExtras.current = { ...latestExtras.current, unusedReceipt: undefined };
			fields.dropUnusedReceipt();
		}
		begin(next);
		if (dirty) fields.draftSubmitted(content);
		const edit = dirty ? startEdit(confirmed, content, unanswered) : undefined;
		startTransition(async () => {
			if (edit) {
				const result = await store(content, edit, unanswered);
				if (result.err) {
					if (mounted.current) fail(result.val.error, result.val.unresolved);
					return;
				}
				const saved = result.val;
				if (!mounted.current) {
					settleUnsaved(editor, content, saved, edit.reviewedPayments, leftOut);
					router.refresh();
					return;
				}
				dropLeftOut();
				const later =
					Boolean(latestInvalid.current) ||
					pendingDecisions(latestExtras.current.reviewedPayments, edit.reviewedPayments).length >
						0 ||
					latestExtras.current.pastedText !== pastedText ||
					latestExtras.current.unusedReceipt !== undefined ||
					Object.keys(changedFields(latestContent.current, content)).length > 0;
				const altered = Object.keys(changedFields(content, storedContent(saved))).length > 0;
				if (altered && (later || next === "save")) {
					// The stored version is not what these fields say, so they start again from it.
					resume(saved, "Borrador guardado.");
					return;
				}
				acknowledge(saved, edit.reviewedPayments);
				// The fields stay open while saving. Anything written since then is not stored yet.
				if (later) {
					setLaterEdits(true);
					router.refresh();
					return;
				}
			}
			if (next === "save") setStatus("Borrador guardado.");
			else {
				if (pastedText) fields.setPendingPaste({ open: false, text: "" });
				dropLeftOut();
				router.push(expenseDraftPath(base.id));
			}
			// Other pages keep a copy of the draft from before this change.
			router.refresh();
		});
	}

	function load(next: ExpenseDraft, keepUnsent: boolean) {
		onReload(
			{
				base: next,
				status: "Estás viendo la última versión guardada.",
				...(keepUnsent ? {} : { extras: undefined }),
			},
			reviewedPayments,
		);
		router.refresh();
	}

	/** Starts the form again from a saved version, keeping what was written while it was saved. */
	function resume(saved: ExpenseDraft, status: string) {
		onReload(
			{
				base: saved,
				content: carryLaterEdits(content, latestContent.current, storedContent(saved)),
				invalidAmounts: latestInvalid.current,
				focusId: document.activeElement?.id,
				status,
			},
			reviewedPayments,
		);
		router.refresh();
	}

	/** `discard` goes back to the stored draft. Only `everything` also drops what is never sent. */
	function saveMerged(
		merged: ExpenseDraftContent,
		latest: ExpenseDraft,
		choice: "edits" | "everything" | { payments: string[] },
	) {
		const discard = typeof choice === "string";
		const keepUnsent = choice !== "everything";
		if (!discard && fields.focusAmountError()) return;
		if (
			keepUnsent &&
			losesUnusedReceipt(fields.extras, merged, stored) &&
			!window.confirm(
				"La versión que elegiste tiene su propia boleta. Se quitará lo que escribiste en «Por productos» y no guardaste. ¿Quieres continuar?",
			)
		)
			return;
		if (!discard && fields.itemization && !receiptEditor.current?.check({ allowUnfinished: true }))
			return;
		// Discarding must also resolve a lost merge response. A retry can already have
		// advanced to our own next revision while the panel still shows the original choice.
		const attempt =
			unanswered && unanswered.from.version >= latest.version ? unanswered : undefined;
		// Even a choice matching the stored payment needs a version check. The
		// payment may have changed again while the comparison was open.
		if (
			!attempt &&
			(discard || (!choice.payments.length && !reviewedPayments.length)) &&
			Object.keys(changedFields(merged, storedContent(latest))).length === 0
		)
			return load(latest, keepUnsent);
		const extras = carryExtras(fields.extras, content, merged, [...people, ...latest.participants]);
		if (extras) {
			extras.reviewedPayments = discard
				? []
				: decidePayments(extras.reviewedPayments, choice.payments);
		}
		// A second conflict and Back must both start from exactly the submitted choice.
		const selected = { base: latest, content: merged, extras };
		begin(selected);
		const from = attempt?.from ?? latest;
		const edit = startEdit(from, merged, attempt, extras?.reviewedPayments);
		startTransition(async () => {
			const result = await store(merged, edit, attempt);
			if (result.err) {
				if (!mounted.current) return;
				const { error, unresolved } = result.val;
				if (error.code === "DRAFT_VERSION_CONFLICT" && error.draft) {
					// Reconcile the person's latest choice, including a discard, rather
					// than the form values from before they made that choice.
					onReload({
						...selected,
						conflict: error.draft,
						unanswered: unresolved,
					});
					return;
				}
				if (isClosed(error)) {
					setUnanswered(unanswered);
					return fail(error);
				}
				// Keep one editable version for both retry and Back. In particular, a
				// later amount edit must never copy payment marks from the rejected split.
				onReload({
					...selected,
					saveError: error,
					recovered: true,
					unanswered: unresolved,
				});
				return;
			}
			if (!mounted.current) {
				settleUnsaved(editor, merged, result.val, edit.reviewedPayments);
				router.refresh();
				return;
			}
			if (discard) return load(result.val, keepUnsent);
			// The draft now also holds someone else's changes, so the form starts from it.
			resume(
				result.val,
				`Borrador guardado. También incluye lo que guardó ${latest.updatedByName}.`,
			);
		});
	}

	async function changeReceipt(file: File | null, onProgress: (percent: number) => void) {
		setReceiptPending(true);
		setFailure(null);
		let result;
		try {
			result = file
				? await uploadDraftReceipt(confirmed.id, file, confirmed.version, onProgress)
				: await removeDraftReceipt(confirmed.id, confirmed.version);
		} finally {
			setReceiptPending(false);
		}
		if (result.ok) {
			setUnanswered(undefined);
			setBase(result.val.draft);
			if (!mounted.current) settleUnsaved(editor, stored, result.val.draft);
			router.refresh();
			return;
		}
		const error = result.val;
		if (error.code === "DRAFT_VERSION_CONFLICT" && error.draft) {
			const decisions = confirmedPayments(error.draft, unanswered);
			if (decisions) {
				acknowledge(error.draft, decisions);
				router.refresh();
				return "Se guardó la edición anterior. Vuelve a intentar el cambio de comprobante.";
			}
			setComparison({ latest: error.draft, edit: unanswered, members: participants });
			// It may be this same change, from an attempt that landed without an answer. A name and a
			// size cannot prove it, so the person looks at the stored file before deciding.
			if (!sameReceipt(error.draft, confirmed)) {
				setConflictNote("El comprobante guardado es otro. Revísalo antes de volver a cambiarlo.");
				return "El comprobante guardado ya había cambiado.";
			}
			setConflictNote("Revisa el comprobante guardado antes de volver a intentarlo.");
			return "No pudimos confirmar el cambio de comprobante.";
		}
		if (isClosed(error)) setFailure(error);
		return error.errors?.receipt?.[0] ?? error.message;
	}

	const current = conflict ?? confirmed;
	const shared = current.visibility === "household";
	const form = (
		<form
			className="grid max-w-full min-w-0 gap-5"
			noValidate
			onSubmit={(event) => {
				event.preventDefault();
				save("review");
			}}
		>
			{loaded.recovered ? (
				<div
					className={`${FORM_COLUMN} border-accent/20 bg-accent/5 flex min-w-0 flex-col gap-3 rounded-2xl border p-4 text-sm leading-6 sm:flex-row sm:items-center sm:justify-between`}
				>
					<p role="status">
						{loaded.saveError && failure && !conflict
							? failure.errors
								? "Conservamos lo que elegiste. Corrige los datos indicados antes de guardar."
								: "Conservamos lo que elegiste. Revisa el borrador y vuelve a guardar para confirmar."
							: conflict
								? `Recuperamos los cambios que no habías guardado, pero ${conflict.updatedByName} guardó otra versión.`
								: dirty
									? "Recuperamos los cambios que no habías guardado."
									: fields.extras.unusedReceipt
										? "Recuperamos lo que escribiste de la boleta. Está en «Por productos»."
										: hasUnsent
											? "Recuperamos el texto de la boleta que no habías agregado."
											: "Los cambios recuperados ya están guardados."}
					</p>
					{/* It keeps its place after saving, so the form does not move. */}
					{conflict ? (
						<Button
							className="shrink-0"
							onClick={() => {
								if (!fields.focusAmountError()) document.getElementById(DRAFT_CONFLICT_ID)?.focus();
							}}
							variant="secondary"
						>
							Elegir qué guardar
						</Button>
					) : (
						<Button
							className={`shrink-0 ${dirty || hasUnsent ? "" : "invisible"}`}
							disabled={locked}
							onClick={() => saveMerged(storedContent(base), base, "everything")}
							variant="secondary"
						>
							Descartar cambios
						</Button>
					)}
				</div>
			) : null}

			<ExpenseFields
				allocationNotice={
					keepAmounts || conflicting.length > 0 ? (
						<div className="text-pending-strong grid min-w-0 gap-2 text-sm [overflow-wrap:anywhere]">
							{conflicting.length > 0 ? (
								conflicting.map(([id, amounts]) => (
									<p key={id}>
										Hay más de un monto para {fields.names.get(id)} (
										{amounts.map((value) => formatMoney(value)).join(", ")}). Escribe un solo monto
										en el campo en blanco antes de guardar cambios en los montos.
									</p>
								))
							) : (
								<>
									<p>
										Los montos guardados no coinciden con esta división. Revisa la diferencia antes
										de cambiarlos. Guardados:{" "}
										{amountIssues
											.map(([id, amounts]) =>
												[fields.names.get(id), ...amounts.map((value) => formatMoney(value))].join(
													" ",
												),
											)
											.join(", ") || "sin montos"}
										.
									</p>
									<Button onClick={() => setUnreviewed(null)} variant="secondary">
										Usar los montos de abajo
									</Button>
								</>
							)}
						</div>
					) : null
				}
				draft
				disabled={Boolean(merging)}
				documentFields={
					<details
						className="border-line min-w-0 border-y sm:col-span-2"
						open={Boolean(initial.merchantRut || initial.folio || initial.receiptType)}
					>
						<summary className="text-accent-strong focus-visible:outline-accent cursor-pointer py-3 text-sm font-semibold focus-visible:outline-2">
							Datos de la boleta o factura (opcional)
						</summary>
						<div className="grid min-w-0 gap-4 pb-5 sm:grid-cols-2">
							<p className="text-ink-muted text-sm leading-5 sm:col-span-2">
								Usamos estos datos para detectar compras repetidas. Si un dato no aparece en el
								documento, déjalo en blanco.
							</p>
							<div className="sm:col-span-2">
								<Field
									id="merchantRut"
									label="RUT del comercio"
									value={merchantRut}
									onChange={(event) => setMerchantRut(event.target.value)}
									maxLength={16}
									error={rut.success ? errors.merchantRut?.[0] : rut.error.issues[0].message}
									hint="Incluye el dígito verificador."
								/>
							</div>
							<Field
								id="receiptType"
								label="Tipo de documento"
								value={receiptType}
								onChange={(event) => setReceiptType(event.target.value)}
								maxLength={50}
								error={errors.receiptType?.[0]}
							/>
							<Field
								id="folio"
								label="Folio"
								value={folio}
								onChange={(event) => setFolio(event.target.value)}
								maxLength={64}
								error={errors.folio?.[0]}
							/>
						</div>
					</details>
				}
				errors={errors}
				expenseKinds={expenseKinds}
				fields={fields}
				isNew
				onAttachReceipt={locked || conflict ? undefined : (file) => attachToDraft.current?.(file)}
				onPresetApplied={(members) => {
					include(members);
					setErrors({});
					setStatus("");
				}}
				presets={presets}
				presetsDisabled={locked}
				receiptEditorRef={receiptEditor}
				receiptOriginal={
					current.receipt && {
						contentType: current.receipt.contentType,
						filename: current.receipt.filename,
						source: `${draftReceiptUrl(base.id)}?v=${current.version}`,
					}
				}
				payers={people.filter((person) => person.active !== false || person.id === fields.payerId)}
				receipt={
					<DraftReceipt
						attachRef={attachToDraft}
						disabled={locked || conflict !== null}
						draftId={base.id}
						onChange={changeReceipt}
						onReadingChange={setReadingReceipt}
						receipt={current.receipt}
						shared={shared}
						unsavedFields={dirty}
					/>
				}
			>
				{conflict && (fields.hasAmountErrors || mustResolve) ? (
					<div className="grid gap-3">
						<Button
							id={DRAFT_CONFLICT_ID}
							onClick={() => {
								if (!fields.focusAmountError())
									document.getElementById("shareAllocations")?.focus();
							}}
							variant="secondary"
						>
							Revisa los montos para comparar los cambios
						</Button>
						<Button
							disabled={locked}
							onClick={() => saveMerged(storedContent(conflict), conflict, "edits")}
							variant="ghost"
						>
							Descartar mis cambios
						</Button>
					</div>
				) : conflict ? (
					<DraftConflict
						base={base}
						edit={comparison?.edit}
						expenseKinds={expenseKinds}
						focusOnMount={conflict !== loaded.conflict}
						key={conflict.version}
						latest={conflict}
						mine={content}
						note={conflictNote}
						onDiscard={() => saveMerged(storedContent(conflict), conflict, "edits")}
						onSave={(merged, payments) => saveMerged(merged, conflict, { payments })}
						participants={people}
						pending={Boolean(merging) || receiptPending}
						reviewedPayments={decisionIds(fields.extras.reviewedPayments)}
						saving={Boolean(merging)}
					/>
				) : null}

				{failure ? (
					<p
						className="border-danger/20 bg-danger/8 text-danger rounded-2xl border p-4 text-sm leading-6"
						ref={failureRef}
						role="alert"
						tabIndex={-1}
					>
						{failure.message}{" "}
						{failure.expenseId ? (
							<Link className="font-semibold underline" href={expenseDraftPath(base.id)}>
								Ver el gasto
							</Link>
						) : isClosed(failure) ? (
							<Link className="font-semibold underline" href="/expenses/drafts">
								Ver tus borradores
							</Link>
						) : null}
					</p>
				) : null}

				<div className="border-line grid gap-4 border-t pt-5">
					<p className="text-ink-muted flex items-start gap-2 text-sm leading-6">
						{shared ? (
							<UsersRound aria-hidden className="mt-1 shrink-0" size={16} />
						) : (
							<LockKeyhole aria-hidden className="mt-1 shrink-0" size={16} />
						)}
						<span>
							<strong className="text-ink font-semibold">
								{shared ? "Toda la casa verá lo que guardes." : "Solo tú verás lo que guardes."}
							</strong>{" "}
							No cambia los saldos hasta que se publique.
						</span>
					</p>
					<div className="flex flex-col gap-3 sm:flex-row sm:items-center">
						<p
							className="text-ink-muted min-h-5 flex-1 text-sm outline-none"
							ref={statusRef}
							role="status"
							tabIndex={-1}
						>
							{pending
								? ""
								: laterEdits && (dirty || hasUnsent)
									? "Borrador guardado. Lo que escribiste después sigue sin guardar."
									: dirty
										? "Tienes cambios sin guardar."
										: status}
						</p>
						<div className="flex flex-col gap-3 sm:flex-row">
							{/* After a conflict these would fail again, so the choice above comes first. */}
							<Button
								disabled={locked || !dirty || conflict !== null || mustResolve || readingReceipt}
								onClick={() => save("save")}
								variant="secondary"
							>
								<SavingLabel saving={pending && busy === "save" && !conflict}>Guardar</SavingLabel>
							</Button>
							<Button
								disabled={locked || conflict !== null || mustResolve || readingReceipt}
								type="submit"
							>
								<SavingLabel saving={pending && busy === "review"}>
									<Save aria-hidden size={18} /> Guardar y revisar
								</SavingLabel>
							</Button>
						</div>
					</div>
				</div>
			</ExpenseFields>
		</form>
	);
	return (
		<>
			<header className={`${FORM_COLUMN} mt-6 mb-8`}>
				<p className="text-accent-strong text-xs font-bold tracking-[0.18em] uppercase">
					{shared ? "Borrador compartido" : "Borrador privado"}
				</p>
				<h1 className="font-display mt-2 text-4xl font-semibold tracking-[-0.03em]">
					Editar borrador
				</h1>
				<p className="text-ink-muted mt-3">
					Guarda aunque falten datos. Antes de publicarlo podrás revisar cómo queda dividido.
				</p>
			</header>
			{form}
		</>
	);
}
