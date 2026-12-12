"use client";

import { LockKeyhole, Save, UsersRound } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { Err, Ok, type Result } from "ts-results";
import { DRAFT_CONFLICT_ID, DraftConflict } from "@/components/expenses/draft-conflict";
import {
	carryLaterEdits,
	changedFields,
	compareDrafts,
	fieldValues,
	holdsAttempt,
	sameReceipt,
	storedContent,
} from "@/components/expenses/draft-content";
import { DraftReceipt, firstControl } from "@/components/expenses/draft-receipt";
import { SavingLabel } from "@/components/expenses/draft-saving-label";
import {
	forgetUnsaved,
	keepUnsaved,
	recoverUnsaved,
	settleUnsaved,
	useLeaveGuard,
} from "@/components/expenses/draft-unsaved";
import {
	draftContentFromFields,
	ExpenseFields,
	type InvalidAmounts,
	useExpenseFields,
} from "@/components/expenses/expense-fields";
import { Button } from "@/components/ui/button";
import { removeDraftReceipt, saveDraft, uploadDraftReceipt } from "@/lib/api/expense-drafts";
import {
	type ExpenseDraft,
	type ExpenseDraftApiError,
	type ExpenseDraftContent,
	expenseDraftPath,
} from "@/lib/types/expense-draft";
import type { ExpenseKind } from "@/lib/types/expense-kind";
import type { Participant } from "@/lib/types/participant";

interface DraftEditorProps {
	draft: ExpenseDraft;
	expenseKinds: ExpenseKind[];
	/** Current members. Former members the draft still names are added so they can be removed. */
	participants: Participant[];
}

interface LoadedDraft {
	/** The stored draft the form compares against and saves on top of. */
	base: ExpenseDraft;
	/** A newer stored draft whose changes clash with these edits. */
	conflict?: ExpenseDraft;
	/** What the form starts with, when it is not simply the stored draft. */
	content?: ExpenseDraftContent;
	/** The field someone was typing in when the form started again. */
	focusId?: string;
	invalidAmounts?: InvalidAmounts;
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

/** The draft was published, discarded, or is no longer shared, so saving again cannot work. */
function isClosed({ code }: ExpenseDraftApiError): boolean {
	return ["DRAFT_ALREADY_PUBLISHED", "DRAFT_DISCARDED", "DRAFT_NOT_FOUND"].includes(code ?? "");
}

function DraftForm({
	expenseKinds,
	loaded,
	onReload,
	participants,
	reloaded,
}: Omit<DraftEditorProps, "draft"> & {
	loaded: LoadedDraft;
	onReload: (next: LoadedDraft) => void;
	reloaded: boolean;
}) {
	const router = useRouter();
	const [base, setBase] = useState(loaded.base);
	const [initial] = useState(() => loaded.content ?? storedContent(loaded.base));
	const people: Participant[] = [
		...participants,
		...loaded.base.participants
			.filter((person) => !participants.some((participant) => participant.id === person.id))
			.map((person) => ({
				...person,
				name: person.active ? person.name : `${person.name} (ya no está en la casa)`,
			})),
	];
	const fields = useExpenseFields(
		{
			...fieldValues(initial),
			invalidAmounts: loaded.invalidAmounts,
			kindId: expenseKinds.some((kind) => kind.id === initial.kindId) ? initial.kindId! : "",
		},
		people,
	);
	const stored = storedContent(base);
	const written = draftContentFromFields(fields);
	const content = {
		...stored,
		...written,
		// A category that was deleted looks empty here, but nobody chose to clear it.
		kindId: written.kindId ?? stored.kindId,
	} as ExpenseDraftContent;
	const dirty = fields.hasAmountErrors || Object.keys(changedFields(content, stored)).length > 0;

	const [errors, setErrors] = useState<Record<string, string[] | undefined>>({});
	const [failure, setFailure] = useState<ExpenseDraftApiError | null>(null);
	const [conflict, setConflict] = useState(loaded.conflict ?? null);
	const [conflictNote, setConflictNote] = useState("");
	const [status, setStatus] = useState(loaded.status ?? "");
	const [laterEdits, setLaterEdits] = useState(false);
	const [busy, setBusy] = useState<"merge" | "review" | "save" | null>(null);
	const [pending, startTransition] = useTransition();
	const [receiptPending, setReceiptPending] = useState(false);
	const locked = pending || receiptPending;

	const statusRef = useRef<HTMLParagraphElement>(null);
	const mounted = useRef(true);
	/** Saves that failed without saying whether they landed. */
	const unanswered = useRef<ExpenseDraftContent[]>([]);
	const latestContent = useRef(content);
	const latestInvalid = useRef(fields.invalidAmounts);
	const snapshot = JSON.stringify({ content, invalidAmounts: fields.invalidAmounts });

	useLeaveGuard({ draftId: base.id, saving: locked, unsaved: dirty });

	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);

	useEffect(() => {
		const current = JSON.parse(snapshot) as {
			content: ExpenseDraftContent;
			invalidAmounts?: InvalidAmounts;
		};
		latestContent.current = current.content;
		latestInvalid.current = current.invalidAmounts;
		if (dirty) keepUnsaved({ base, ...current });
		else forgetUnsaved(base.id);
	}, [base, dirty, snapshot]);

	// The review page links to the field that needs attention.
	useEffect(() => {
		if (reloaded) {
			const typing = loaded.focusId ? document.getElementById(loaded.focusId) : null;
			(typing ?? statusRef.current)?.focus({ preventScroll: Boolean(typing) });
			return;
		}
		const target = document.getElementById(window.location.hash.slice(1));
		if (!target) return;
		const control = target.matches("input, select, textarea") ? target : firstControl(target);
		control?.focus({ preventScroll: true });
		target.scrollIntoView({ block: "center" });
	}, [loaded.focusId, reloaded]);

	// Saving disables the button that started it, which would leave a keyboard user nowhere.
	useEffect(() => {
		if (status && document.activeElement === document.body)
			statusRef.current?.focus({ preventScroll: true });
	}, [status]);

	function begin(next: "merge" | "review" | "save") {
		setBusy(next);
		setErrors({});
		setFailure(null);
		setStatus("");
		setLaterEdits(false);
	}

	/**
	 * Saves `sent` on top of `from`. A version conflict is our own doing when the draft holds exactly
	 * what an attempt from here wrote: then only its answer was lost, and whatever is still missing is
	 * saved on top of it. Any other newer version is returned as a conflict.
	 */
	async function store(
		from: ExpenseDraft,
		sent: ExpenseDraftContent,
	): Promise<Result<ExpenseDraft, { error: ExpenseDraftApiError; from: ExpenseDraft }>> {
		const patch = changedFields(sent, storedContent(from));
		if (Object.keys(patch).length === 0) return Ok(from);
		const result = await saveDraft(from.id, patch, from.version);
		if (result.ok) {
			unanswered.current = [];
			return Ok(result.val.draft);
		}
		const error = result.val;
		if (error.code !== "DRAFT_VERSION_CONFLICT" || !error.draft) {
			if (!error.errors) unanswered.current.push(sent);
			return Err({ error, from });
		}
		const current = error.draft;
		return [sent, ...unanswered.current].some((attempt) => holdsAttempt(from, attempt, current))
			? store(current, sent)
			: Err({ error, from });
	}

	function fail(error: ExpenseDraftApiError, from: ExpenseDraft) {
		if (error.code !== "DRAFT_VERSION_CONFLICT" || !error.draft) {
			setErrors(error.errors ?? {});
			setFailure(error);
			return;
		}
		const { mine, overlapping } = compareDrafts(
			storedContent(from),
			latestContent.current,
			storedContent(error.draft),
		);
		if (!latestInvalid.current && mine.length === 0 && overlapping.length === 0) {
			onReload({ base: error.draft, status: "Esos cambios ya estaban guardados." });
			router.refresh();
			return;
		}
		setConflictNote("");
		setConflict(error.draft);
	}

	function save(next: "review" | "save") {
		if (fields.focusAmountError() || locked || conflict) return;
		begin(next);
		startTransition(async () => {
			if (dirty) {
				const result = await store(base, content);
				if (result.err) {
					const { error, from } = result.val;
					// An earlier attempt may have landed before this one failed.
					setBase(from);
					return fail(error, from);
				}
				const saved = result.val;
				if (!mounted.current) {
					settleUnsaved(base, content, saved);
					router.refresh();
					return;
				}
				const later =
					Boolean(latestInvalid.current) ||
					Object.keys(changedFields(latestContent.current, content)).length > 0;
				const altered = Object.keys(changedFields(content, storedContent(saved))).length > 0;
				if (altered && (later || next === "save")) {
					// The stored version is not what these fields say, so they start again from it.
					resume(saved, "Borrador guardado.");
					return;
				}
				setBase(saved);
				// The fields stay open while saving. Anything written since then is not stored yet.
				if (later) {
					setLaterEdits(true);
					router.refresh();
					return;
				}
			}
			if (next === "save") setStatus("Borrador guardado.");
			else router.push(expenseDraftPath(base.id));
			// Other pages keep a copy of the draft from before this change.
			router.refresh();
		});
	}

	function load(next: ExpenseDraft) {
		onReload({ base: next, status: "Estás viendo la última versión guardada." });
		router.refresh();
	}

	/** Starts the form again from a saved version, keeping what was written while it was saved. */
	function resume(saved: ExpenseDraft, status: string) {
		onReload({
			base: saved,
			content: carryLaterEdits(content, latestContent.current, storedContent(saved)),
			invalidAmounts: latestInvalid.current,
			focusId: document.activeElement?.id,
			status,
		});
		router.refresh();
	}

	function saveMerged(merged: ExpenseDraftContent, latest: ExpenseDraft) {
		if (fields.focusAmountError()) return;
		// Every choice went to the stored version, so there is nothing left to save.
		if (Object.keys(changedFields(merged, storedContent(latest))).length === 0) return load(latest);
		begin("merge");
		startTransition(async () => {
			const result = await store(latest, merged);
			// The fields still hold the edits from before the choice, so they keep their own base.
			if (result.err) return fail(result.val.error, base);
			if (!mounted.current) {
				settleUnsaved(base, content, result.val);
				router.refresh();
				return;
			}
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
		const result = file
			? await uploadDraftReceipt(base.id, file, base.version, onProgress)
			: await removeDraftReceipt(base.id, base.version);
		setReceiptPending(false);
		if (result.ok) {
			setBase(result.val.draft);
			if (!mounted.current) settleUnsaved(base, stored, result.val.draft);
			router.refresh();
			return;
		}
		const error = result.val;
		if (error.code === "DRAFT_VERSION_CONFLICT" && error.draft) {
			setConflict(error.draft);
			// It may be this same change, from an attempt that landed without an answer. A name and a
			// size cannot prove it, so the person looks at the stored file before deciding.
			if (!sameReceipt(error.draft, base)) {
				setConflictNote("El comprobante guardado es otro. Revísalo antes de volver a cambiarlo.");
				return "El comprobante guardado ya había cambiado.";
			}
			setConflictNote("El comprobante no cambió. Cuando sigas, vuelve a intentarlo.");
			return "El comprobante no cambió.";
		}
		if (isClosed(error)) setFailure(error);
		return error.errors?.receipt?.[0] ?? error.message;
	}

	const shared = base.visibility === "household";
	return (
		<form
			className="grid max-w-full min-w-0 gap-7"
			noValidate
			onSubmit={(event) => {
				event.preventDefault();
				save("review");
			}}
		>
			{loaded.recovered ? (
				<div className="border-accent/20 bg-accent/5 flex min-w-0 flex-col gap-3 rounded-2xl border p-4 text-sm leading-6 sm:flex-row sm:items-center sm:justify-between">
					<p role="status">
						{conflict
							? `Recuperamos los cambios que no habías guardado, pero ${conflict.updatedByName} guardó otra versión.`
							: dirty
								? "Recuperamos los cambios que no habías guardado."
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
							className={`shrink-0 ${dirty ? "" : "invisible"}`}
							disabled={locked}
							onClick={() => load(base)}
							variant="secondary"
						>
							Descartar cambios
						</Button>
					)}
				</div>
			) : null}

			{/* The chosen version replaces these fields, so nothing can be written while it is saved. */}
			<fieldset className="contents" disabled={pending && busy === "merge"}>
				<ExpenseFields
					draft
					errors={errors}
					expenseKinds={expenseKinds}
					fields={fields}
					isNew
					payers={people.filter(
						(person) =>
							participants.some((participant) => participant.id === person.id) ||
							person.id === initial.paidByParticipantId,
					)}
					receipt={
						<DraftReceipt
							disabled={locked || conflict !== null}
							draftId={base.id}
							onChange={changeReceipt}
							receipt={base.receipt}
							shared={shared}
							unsavedFields={dirty}
						/>
					}
				/>
			</fieldset>

			{conflict && fields.hasAmountErrors ? (
				<Button onClick={fields.focusAmountError} variant="secondary">
					Revisa los montos para comparar los cambios
				</Button>
			) : conflict ? (
				<DraftConflict
					base={base}
					expenseKinds={expenseKinds}
					focusOnMount={conflict !== loaded.conflict}
					key={conflict.version}
					latest={conflict}
					mine={content}
					note={conflictNote}
					onDiscard={() => load(conflict)}
					onSave={(merged) => saveMerged(merged, conflict)}
					participants={[...base.participants, ...conflict.participants, ...people]}
					pending={locked}
					saving={pending}
				/>
			) : null}

			{failure ? (
				<p
					className="border-danger/20 bg-danger/8 text-danger rounded-2xl border p-4 text-sm leading-6"
					role="alert"
				>
					{failure.message}{" "}
					{failure.expenseId ? (
						<Link className="font-semibold underline" href={`/expenses/${failure.expenseId}`}>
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
							: !dirty
								? status
								: laterEdits
									? "Borrador guardado. Lo que escribiste después sigue sin guardar."
									: "Tienes cambios sin guardar."}
					</p>
					<div className="flex flex-col gap-3 sm:flex-row">
						{/* After a conflict these would fail again, so the choice above comes first. */}
						<Button
							disabled={locked || !dirty || conflict !== null}
							onClick={() => save("save")}
							variant="secondary"
						>
							<SavingLabel saving={pending && busy === "save" && !conflict}>Guardar</SavingLabel>
						</Button>
						<Button disabled={locked || conflict !== null} type="submit">
							<SavingLabel saving={pending && busy === "review"}>
								<Save aria-hidden size={18} /> Guardar y revisar
							</SavingLabel>
						</Button>
					</div>
				</div>
			</div>
		</form>
	);
}
