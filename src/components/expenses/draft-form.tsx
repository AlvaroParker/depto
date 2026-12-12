"use client";

import { ExternalLink, FileCheck2, Save, Trash2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import {
	draftContentFromFields,
	ExpenseFields,
	useExpenseFields,
} from "@/components/expenses/expense-fields";
import { AttachmentInput } from "@/components/ui/attachment-input";
import { Button } from "@/components/ui/button";
import {
	draftReceiptUrl,
	removeDraftReceipt,
	saveDraft,
	uploadDraftReceipt,
} from "@/lib/api/expense-drafts";
import { RECEIPT_CONTENT_TYPES } from "@/lib/const/receipts";
import {
	type ExpenseDraft,
	type ExpenseDraftApiError,
	type ExpenseDraftPatch,
	expenseDraftPath,
} from "@/lib/types/expense-draft";
import type { ExpenseKind } from "@/lib/types/expense-kind";
import type { Participant } from "@/lib/types/participant";
import { receiptFileError } from "@/lib/util/receipt-file";

interface DraftEditorProps {
	draft: ExpenseDraft;
	expenseKinds: ExpenseKind[];
	/** Current members. Former members the draft still names are added so they can be removed. */
	participants: Participant[];
}

/** Starts the form again whenever a different stored draft replaces the one being edited. */
export function DraftEditor({ draft, ...props }: DraftEditorProps) {
	const [loaded, setLoaded] = useState({ draft, revision: 0 });
	return (
		<DraftForm
			draft={loaded.draft}
			key={loaded.revision}
			onReload={(next) => setLoaded((current) => ({ draft: next, revision: current.revision + 1 }))}
			reloaded={loaded.revision > 0}
			{...props}
		/>
	);
}

/** The top-level fields that differ, so saving never overwrites what someone else changed. */
function changedFields(current: ExpenseDraftPatch, saved: ExpenseDraftPatch): ExpenseDraftPatch {
	return Object.fromEntries(
		Object.entries(current).filter(
			([field, value]) =>
				JSON.stringify(value) !== JSON.stringify(saved[field as keyof ExpenseDraftPatch]),
		),
	);
}

function DraftForm({
	draft,
	expenseKinds,
	onReload,
	participants,
	reloaded,
}: DraftEditorProps & { onReload: (draft: ExpenseDraft) => void; reloaded: boolean }) {
	const router = useRouter();
	const { content } = draft;
	const people: Participant[] = [
		...participants,
		...draft.participants
			.filter((person) => !participants.some((participant) => participant.id === person.id))
			.map((person) => ({ ...person, name: `${person.name} (ya no está en la casa)` })),
	];
	const fields = useExpenseFields(
		{
			amountMinor: content.amountMinor,
			description: content.description ?? "",
			expenseDate: content.expenseDate ?? "",
			initialPaidParticipantIds: content.initialPaidParticipantIds,
			itemization: content.itemization,
			kindId: expenseKinds.some((kind) => kind.id === content.kindId) ? content.kindId! : "",
			name: content.name ?? "",
			participantIds: content.participantIds,
			payerId: content.paidByParticipantId ?? "",
			sendEmailNotifications: content.sendEmailNotifications,
			shareAmounts: Object.fromEntries(
				content.shareAllocations.map((share) => [share.participantId, share.shareAmountMinor]),
			),
			splitMode: content.splitMode,
		},
		people,
	);
	const current = draftContentFromFields(fields);
	const [saved, setSaved] = useState(current);
	const [version, setVersion] = useState(draft.version);
	const [receipt, setReceipt] = useState(draft.receipt);
	const [progress, setProgress] = useState<number | null>(null);
	const [errors, setErrors] = useState<Record<string, string[] | undefined>>({});
	const [failure, setFailure] = useState<ExpenseDraftApiError | null>(null);
	const statusRef = useRef<HTMLParagraphElement>(null);
	const [status, setStatus] = useState(reloaded ? "Estás viendo la última versión guardada." : "");
	const [busy, setBusy] = useState<"receipt" | "review" | "save" | null>(null);
	const [pending, startTransition] = useTransition();
	const changes = changedFields(current, saved);
	const dirty = Object.keys(changes).length > 0;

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
			if (window.confirm("Tienes cambios sin guardar. ¿Quieres salir y perderlos?")) return;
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

	// The review page links to the field that needs attention.
	useEffect(() => {
		if (reloaded) {
			statusRef.current?.focus();
			return;
		}
		const target = document.getElementById(window.location.hash.slice(1));
		if (!target) return;
		const control = target.matches("input, select, textarea")
			? target
			: target.querySelector<HTMLElement>("input:not([disabled]), button:not([disabled])");
		control?.focus({ preventScroll: true });
		target.scrollIntoView({ block: "center" });
	}, [reloaded]);

	function fail(error: ExpenseDraftApiError) {
		setErrors(error.errors ?? {});
		setFailure(error);
		setStatus("");
	}

	function save(next: "review" | "save", expectedVersion = version) {
		setBusy(next);
		setErrors({});
		setFailure(null);
		startTransition(async () => {
			if (dirty) {
				const result = await saveDraft(draft.id, changes, expectedVersion);
				if (result.err) return fail(result.val);
				// The draft now also holds someone else's changes, so the form starts from it.
				if (expectedVersion !== version) return onReload(result.val.draft);
				setVersion(result.val.draft.version);
				setSaved(current);
			}
			if (next === "save") {
				setStatus("Borrador guardado.");
				// Other pages keep a copy of the draft from before this change.
				router.refresh();
				return;
			}
			router.push(expenseDraftPath(draft.id));
			router.refresh();
		});
	}

	function changeReceipt(file: File | null) {
		setErrors({});
		setFailure(null);
		setStatus("");
		const receiptError = file && receiptFileError(file);
		if (receiptError) {
			setErrors({ receipt: [receiptError] });
			return;
		}
		setBusy("receipt");
		startTransition(async () => {
			if (file) setProgress(0);
			const result = file
				? await uploadDraftReceipt(draft.id, file, version, setProgress)
				: await removeDraftReceipt(draft.id, version);
			setProgress(null);
			if (result.err) return fail(result.val);
			setVersion(result.val.draft.version);
			setReceipt(result.val.draft.receipt);
			setStatus(file ? "Comprobante guardado." : "Comprobante eliminado.");
			router.refresh();
		});
	}

	const latest = failure?.code === "DRAFT_VERSION_CONFLICT" ? failure.draft : undefined;
	const gone = Boolean(
		failure?.code && ["DRAFT_DISCARDED", "DRAFT_NOT_FOUND"].includes(failure.code),
	);
	return (
		<form
			className="grid max-w-full min-w-0 gap-7"
			noValidate
			onSubmit={(event) => {
				event.preventDefault();
				save("review");
			}}
		>
			<ExpenseFields
				draft
				errors={errors}
				expenseKinds={expenseKinds}
				fields={fields}
				isNew
				payers={people.filter(
					(person) =>
						participants.some((participant) => participant.id === person.id) ||
						person.id === content.paidByParticipantId,
				)}
				receipt={
					<div className="scroll-mt-4" id="receipt">
						<AttachmentInput
							accept={RECEIPT_CONTENT_TYPES}
							chooseLabel={
								progress !== null
									? `Subiendo ${progress}%`
									: receipt
										? "Reemplazar archivo"
										: "Elegir archivo"
							}
							disabled={pending}
							hint="JPG, PNG, WebP o PDF · máximo 10 MB. Se guarda al elegirlo."
							label="Comprobante (opcional)"
							onChange={changeReceipt}
						/>
						{receipt ? (
							<div className="border-line mt-3 flex min-w-0 flex-wrap items-center justify-between gap-x-4 border-t pt-2">
								<a
									className="text-accent-strong inline-flex min-h-11 max-w-full min-w-0 items-center gap-2 text-sm font-semibold"
									href={draftReceiptUrl(draft.id)}
									rel="noreferrer"
									target="_blank"
								>
									<FileCheck2 aria-hidden className="shrink-0" size={18} />
									<span className="min-w-0 [overflow-wrap:anywhere]">Ver {receipt.filename}</span>
									<ExternalLink aria-hidden className="shrink-0" size={14} />
								</a>
								<Button
									className="-mr-3 px-3"
									disabled={pending}
									onClick={() => changeReceipt(null)}
									variant="ghost"
								>
									<Trash2 aria-hidden size={16} /> Quitar comprobante
								</Button>
							</div>
						) : null}
					</div>
				}
			/>

			{failure ? (
				<div
					className="border-danger/20 bg-danger/8 grid gap-3 rounded-2xl border p-4 text-sm leading-6"
					role="alert"
				>
					{latest ? (
						<>
							<p>
								<strong className="block">
									{latest.updatedByName} guardó cambios mientras editabas
								</strong>
								{dirty
									? "Puedes guardar los campos que cambiaste tú sobre esa versión, o descartar tus cambios y ver la suya."
									: "Carga la versión guardada para seguir."}
							</p>
							<div className="flex flex-col gap-2 sm:flex-row">
								{dirty ? (
									<Button disabled={pending} onClick={() => save("save", latest.version)}>
										Guardar mis cambios
									</Button>
								) : null}
								<Button disabled={pending} onClick={() => onReload(latest)} variant="secondary">
									{dirty ? "Descartar mis cambios" : "Cargar versión guardada"}
								</Button>
							</div>
						</>
					) : (
						<p className="text-danger">
							{failure.message}{" "}
							{failure.expenseId ? (
								<Link className="font-semibold underline" href={`/expenses/${failure.expenseId}`}>
									Ver el gasto
								</Link>
							) : gone ? (
								<Link className="font-semibold underline" href="/expenses/drafts">
									Ver tus borradores
								</Link>
							) : null}
						</p>
					)}
				</div>
			) : null}

			<div className="flex flex-col gap-3 sm:flex-row sm:items-center">
				<p
					className="text-ink-muted min-h-5 flex-1 text-sm outline-none"
					ref={statusRef}
					role="status"
					tabIndex={-1}
				>
					{progress !== null
						? `Subiendo comprobante: ${progress}%`
						: pending
							? ""
							: dirty
								? "Tienes cambios sin guardar."
								: status}
				</p>
				<div className="flex flex-col-reverse gap-3 sm:flex-row">
					{/* After a conflict these would fail again, so the choice above comes first. */}
					<Button
						disabled={pending || !dirty || Boolean(latest)}
						onClick={() => save("save")}
						variant="secondary"
					>
						{pending && busy === "save" ? "Guardando…" : "Guardar"}
					</Button>
					<Button disabled={pending || Boolean(latest)} type="submit">
						<Save aria-hidden size={18} />
						{pending && busy === "review" ? "Guardando…" : "Guardar y revisar"}
					</Button>
				</div>
			</div>
		</form>
	);
}
