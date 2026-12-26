"use client";

import { LockKeyhole, Send, Trash2, UsersRound } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { useUnsavedDraft } from "@/components/expenses/draft-unsaved";
import { DuplicateDialog, useDuplicateReview } from "@/components/expenses/review/duplicate-review";
import { ReviewTaps, useConfirmationGesture } from "@/components/ui/use-confirmation-gesture";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { discardDraft, publishDraft, setDraftVisibility } from "@/lib/api/expense-drafts";
import {
	type ExpenseDraft,
	type ExpenseDraftApiError,
	expenseDraftPath,
} from "@/lib/types/expense-draft";

interface DraftActionsProps {
	draft: Pick<
		ExpenseDraft,
		"canDiscard" | "creatorName" | "id" | "isCreator" | "version" | "visibility"
	>;
	householdName: string;
	ready: boolean;
	sendEmail: boolean;
}

/**
 * Every action names the version on screen. If someone changed the draft meanwhile, nothing
 * happens and the page shows the current version so the person decides again.
 */
export function DraftActions({ draft, householdName, ready, sendEmail }: DraftActionsProps) {
	const router = useRouter();
	const revision = `${draft.id}:${draft.version}`;
	const [discarding, setDiscarding] = useState<string | null>(null);
	const [action, setAction] = useState<"discard" | "publish" | "share" | null>(null);
	const [error, setError] = useState<ExpenseDraftApiError | null>(null);
	const [announcement, setAnnouncement] = useState("");
	const [pending, startTransition] = useTransition();
	const duplicates = useDuplicateReview();
	const trigger = useConfirmationGesture();
	const shared = draft.visibility === "household";
	const unsaved = useUnsavedDraft(draft.id);

	// A page refresh can replace the draft underneath an open dialog, or while
	// an earlier publication request is still looking for similar purchases.
	const publishing = duplicates.reviewedContent;
	if (
		(discarding && (discarding !== revision || !draft.canDiscard || unsaved)) ||
		(publishing && (publishing !== revision || !ready || unsaved))
	) {
		setDiscarding(null);
		duplicates.close();
		setError({ message: "El borrador cambió. Revísalo otra vez antes de continuar." });
	}

	function fail(failure: ExpenseDraftApiError) {
		setError(
			failure.code === "DRAFT_VERSION_CONFLICT"
				? {
						...failure,
						message: `${failure.draft?.updatedByName ?? "Alguien"} cambió el borrador mientras lo revisabas. Esta es la versión actual: revísala antes de continuar.`,
					}
				: failure,
		);
		// Publishing can also fail because of something outside the draft, such as a deleted category.
		router.refresh();
	}

	function run(name: "discard" | "publish" | "share", operation: () => Promise<void>) {
		setAction(name);
		setError(null);
		setAnnouncement("");
		startTransition(operation);
	}

	function publish() {
		run("publish", async () => {
			const { acknowledgedDuplicates } = duplicates.begin(revision);
			const result = await publishDraft(draft.id, draft.version, acknowledgedDuplicates);
			if (result.err) {
				if (duplicates.handle(result.val)) return;
				// The page underneath shows the draft as it is now, next to what went wrong.
				duplicates.close();
				return fail(result.val);
			}
			duplicates.close();
			// A closed draft can be replayed after deletion. Its page explains what happened.
			if (result.val.expense) router.replace(`/expenses/${result.val.expenseId}`);
			router.refresh();
		});
	}

	function toggleShared() {
		run("share", async () => {
			const result = await setDraftVisibility(
				draft.id,
				shared ? "private" : "household",
				draft.version,
			);
			if (result.err) return fail(result.val);
			setAnnouncement(
				shared ? "El borrador volvió a ser privado." : "Compartiste el borrador con la casa.",
			);
			router.refresh();
		});
	}

	function discard() {
		run("discard", async () => {
			const result = await discardDraft(draft.id, draft.version);
			if (result.err) {
				setDiscarding(null);
				return fail(result.val);
			}
			router.replace("/expenses/drafts");
			router.refresh();
		});
	}

	if (unsaved) {
		return (
			<section className="border-accent/30 bg-paper grid gap-3 rounded-3xl border p-5">
				<h2 className="font-semibold">Tienes cambios sin guardar en esta pestaña</h2>
				<p className="text-ink-muted text-sm leading-6">
					Aquí ves la versión guardada. Revisa tus cambios antes de publicar, compartir o descartar
					el borrador. Se perderán si recargas o cierras la pestaña.
				</p>
				<Link
					className="text-accent-strong inline-flex min-h-11 items-center font-semibold underline"
					href={`${expenseDraftPath(draft.id)}/edit`}
				>
					Retomar mis cambios
				</Link>
			</section>
		);
	}
	return (
		<>
			<div className="border-line bg-paper divide-line shadow-card min-w-0 divide-y rounded-3xl border">
				<section aria-labelledby="publish-title" className="p-5">
					<h2 className="font-semibold" id="publish-title">
						{ready ? "Listo para publicar" : "Todavía no se puede publicar"}
					</h2>
					<p className="text-ink-muted mt-1 text-sm leading-6">
						{ready
							? `Si hay una compra parecida, te preguntaremos antes de publicar. Al publicar, el gasto se sumará a los saldos de la casa. ${
									sendEmail
										? "Avisaremos a quienes participan y tienen el correo verificado."
										: "No enviaremos avisos por correo."
								}`
							: "Completa lo que falta y vuelve a revisarlo. Nada se suma a los saldos hasta entonces."}
					</p>
					{error ? (
						<p
							className="border-danger/20 bg-danger/8 text-danger mt-4 rounded-xl border px-4 py-3 text-sm leading-6"
							role="alert"
						>
							{error.message}{" "}
							{error.expenseId ? (
								<Link className="font-semibold underline" href={expenseDraftPath(draft.id)}>
									Ver el gasto
								</Link>
							) : null}
						</p>
					) : null}
					{ready ? (
						// Not `disabled`, so closing the review returns keyboard focus here.
						<Button
							aria-disabled={pending}
							className="mt-4 w-full aria-disabled:cursor-not-allowed aria-disabled:opacity-55"
							onClick={(event) => {
								trigger.remember(event);
								if (!pending) publish();
							}}
						>
							<Send aria-hidden size={17} />
							{pending && action === "publish" ? "Publicando gasto…" : "Publicar gasto"}
						</Button>
					) : (
						<Link
							className="bg-accent text-accent-foreground hover:bg-accent-strong focus-visible:outline-accent mt-4 inline-flex min-h-11 w-full items-center justify-center rounded-full px-5 text-sm font-semibold transition focus-visible:outline-2 focus-visible:outline-offset-2"
							href={`${expenseDraftPath(draft.id)}/edit`}
						>
							Completar borrador
						</Link>
					)}
				</section>

				<section aria-labelledby="share-title" className="p-5">
					<h2 className="flex items-center gap-2 font-semibold" id="share-title">
						{shared ? <UsersRound aria-hidden size={17} /> : <LockKeyhole aria-hidden size={17} />}
						{shared ? "Compartido con la casa" : "Solo tú lo ves"}
					</h2>
					<p className="text-ink-muted mt-1 text-sm leading-6 [overflow-wrap:anywhere]">
						{!shared
							? `Si lo compartes, todas las personas de ${householdName} podrán verlo, editarlo y publicarlo.`
							: draft.isCreator
								? `Todas las personas de ${householdName} pueden verlo, editarlo y publicarlo.`
								: `${draft.creatorName} lo compartió. Puedes editarlo y publicarlo.`}
					</p>
					{draft.isCreator ? (
						<Button
							className="mt-4 w-full"
							disabled={pending}
							onClick={toggleShared}
							variant="secondary"
						>
							{pending && action === "share"
								? "Guardando…"
								: shared
									? "Dejar de compartir"
									: "Compartir con la casa"}
						</Button>
					) : null}
					<p aria-live="polite" className="sr-only" role="status">
						{announcement}
					</p>
				</section>

				{draft.canDiscard ? (
					<div className="p-3">
						<Button
							className="text-danger hover:text-danger-strong w-full"
							disabled={pending}
							onClick={(event) => {
								trigger.remember(event);
								setDiscarding(revision);
							}}
							variant="ghost"
						>
							<Trash2 aria-hidden size={16} /> Descartar borrador
						</Button>
					</div>
				) : null}
			</div>

			<ReviewTaps value={trigger.lastTap}>
				<DuplicateDialog
					{...duplicates.dialog}
					action="publish"
					onClose={duplicates.close}
					onConfirm={() => {
						duplicates.acknowledge();
						publish();
					}}
					pending={pending}
				/>
			</ReviewTaps>
			<Dialog
				description={
					shared
						? "Se borrarán sus datos y su comprobante para todas las personas de la casa. No se puede deshacer."
						: "Se borrarán sus datos y su comprobante. No se puede deshacer."
				}
				onClose={() => {
					if (!pending) setDiscarding(null);
				}}
				open={discarding === revision}
				title="¿Descartar este borrador?"
			>
				<div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
					<Button disabled={pending} onClick={() => setDiscarding(null)} variant="secondary">
						Conservar borrador
					</Button>
					<Button
						disabled={pending}
						onPointerDown={trigger.onPointerDown}
						onClick={(event) => {
							if (trigger.accept(event)) discard();
						}}
						variant="danger"
					>
						{pending && action === "discard" ? "Descartando…" : "Descartar"}
					</Button>
				</div>
			</Dialog>
		</>
	);
}
