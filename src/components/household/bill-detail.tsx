"use client";

import Link from "next/link";
import { ExternalLink, Paperclip } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { AttachmentInput } from "@/components/ui/attachment-input";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { apiRequest } from "@/lib/api/client";
import type { AppliedNotice } from "@/lib/types/bill-observations";
import { RECEIPT_CONTENT_TYPES } from "@/lib/const/receipts";
import type { BillCandidates, BillChange, MonthlyBill } from "@/lib/types/household-bills";
import { formatExpenseDate, formatMoney } from "@/lib/util/format";
import { santiagoDate } from "@/lib/types/household-bills";
import { expenseDraftPath } from "@/lib/types/expense-draft";
import {
	BillChargeDetail,
	BillDraftDetail,
	BillProposalDetail,
	disclosure,
	textLink,
} from "./bill-proposal";

const path = "/api/household-bills";

const pageButton = "aria-disabled:cursor-not-allowed aria-disabled:opacity-55";

function Candidates({
	bill,
	names,
	link,
}: {
	bill: MonthlyBill;
	names: ReadonlyMap<string, string>;
	link: (id: string, version: number) => void;
}) {
	const [query, setQuery] = useState({
		month: bill.paidOn?.slice(0, 7) ?? bill.month,
		page: 1,
		paging: false,
	});
	const status = useRef<HTMLParagraphElement>(null);
	const [attempt, setAttempt] = useState(0);
	const [loaded, setLoaded] = useState<{
		month: string;
		page: number;
		result: BillCandidates;
	} | null>(null);
	const [error, setError] = useState("");
	const { month, page } = query;
	useEffect(() => {
		const controller = new AbortController();
		const params = new URLSearchParams({
			month: bill.month,
			ruleId: bill.ruleId,
			expenseMonth: month,
			page: String(page),
		});
		apiRequest<BillCandidates>(path + "/candidates?" + params, { signal: controller.signal }).then(
			(response) => {
				if (controller.signal.aborted) return;
				if (response.err) setError(response.val.message);
				else setLoaded({ month, page, result: response.val });
			},
		);
		return () => controller.abort();
	}, [month, page, attempt, bill.month, bill.ruleId]);
	// The previous page stays in place while the next one loads, so the pagination buttons
	// and keyboard focus keep their place, and a failure can still go back or retry.
	const ready = !error && loaded?.month === month && loaded.page === page ? loaded.result : null;
	const loading = !error && !ready;
	const shown = error ? null : (ready ?? loaded?.result);
	function move(value: string, nextPage: number) {
		if (!value || nextPage < 1 || (month === value && page === nextPage)) return;
		setError("");
		// Keep both buttons until the person changes month. Returning to a shorter first
		// page should not remove the focused button, even while the response is pending.
		setQuery({ month: value, page: nextPage, paging: value === month });
	}
	function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const expenseId = new FormData(event.currentTarget).get("expense");
		const selected = ready?.expenses.find((e) => e.id === expenseId);
		if (selected) link(selected.id, selected.version);
	}
	return (
		<form onSubmit={submit} className="grid min-w-0 gap-3 pb-4">
			<Field
				type="month"
				id="expenseMonth"
				label="Mes del gasto"
				min="1000-01"
				max="9999-12"
				value={month}
				onChange={(event) => move(event.target.value, 1)}
			/>
			<p className="text-ink-muted">
				Elige el gasto que corresponde a esta cuenta. Puede ser de otro mes.
			</p>
			<div aria-busy={loading} className="grid min-w-0 gap-3">
				<p role="status" ref={status} tabIndex={-1}>
					{loading
						? "Buscando gastos…"
						: ready && !ready.expenses.length
							? page > 1
								? "No quedan gastos en esta página."
								: "No hay gastos en ese mes."
							: ready && (query.paging || ready.more || attempt > 0)
								? "Página " + page
								: ""}
				</p>
				{error && (
					<div className="grid gap-2">
						<p className="text-danger" role="alert">
							{error}
						</p>
						<Button
							variant="secondary"
							className="justify-self-start"
							onClick={() => {
								status.current?.focus();
								setError("");
								setAttempt((n) => n + 1);
							}}
						>
							Reintentar
						</Button>
					</div>
				)}
				{shown && shown.expenses.length > 0 && (
					<fieldset
						aria-label="Gastos disponibles"
						className={"divide-line min-w-0 divide-y" + (ready ? "" : " opacity-55")}
						disabled={!ready}
					>
						{shown.expenses.map((e) => (
							<label key={e.id} className="flex items-center gap-3 py-3">
								<input
									type="radio"
									value={e.id}
									name="expense"
									className="accent-accent size-5 shrink-0"
									disabled={e.linked || e.currency !== "CLP"}
									required
								/>
								<span className="grid min-w-0 gap-1">
									<span className="font-semibold">
										{e.name} · {formatMoney(e.amountMinor, e.currency)}
									</span>
									<span className="text-ink-muted">
										{formatExpenseDate(e.expenseDate)} · {names.get(e.payerId) ?? e.payer}
									</span>
									{e.linked ? (
										<span>Ya vinculado</span>
									) : e.currency !== "CLP" ? (
										<span>En otra moneda. No se puede vincular.</span>
									) : e.suggested ? (
										<span className="text-positive-strong">Coincide con la regla</span>
									) : null}
									<Link
										href={"/expenses/" + e.id}
										target="_blank"
										rel="noopener"
										className={textLink}
									>
										Ver gasto <ExternalLink aria-hidden size={14} />
									</Link>
								</span>
							</label>
						))}
					</fieldset>
				)}
				{(query.paging || ready?.more) && (
					// aria-disabled keeps a focused button focused when its page has no neighbour.
					<div className="flex flex-wrap gap-2">
						<Button
							variant="secondary"
							className={pageButton}
							aria-disabled={page === 1}
							onClick={() => move(month, page - 1)}
						>
							Anterior
						</Button>
						<Button
							variant="secondary"
							className={pageButton}
							aria-disabled={!ready?.more}
							onClick={() => {
								if (ready?.more) move(month, page + 1);
							}}
						>
							Siguiente
						</Button>
					</div>
				)}
				{ready && ready.expenses.length > 0 && (
					<Button
						type="submit"
						disabled={ready.expenses.every((e) => e.linked || e.currency !== "CLP")}
					>
						Vincular gasto
					</Button>
				)}
			</div>
		</form>
	);
}

export function BillDetail({
	applied,
	opened,
	latest,
	names,
	today,
	viewerId,
	close,
	saved,
}: {
	applied?: AppliedNotice;
	/** The bill as the person opened it. Every write names this revision. */
	opened: MonthlyBill;
	/** The same bill in the newest page data, or null when the month no longer has it. */
	latest: MonthlyBill | null;
	names: ReadonlyMap<string, string>;
	today: string;
	viewerId: string;
	close: () => void;
	saved: (message: string) => void;
}) {
	const router = useRouter();
	const [pinned, setPinned] = useState(opened);
	// Reimbursements and expense links can change without a new revision. Show them, but
	// keep the opened bill, its edits and selections once someone else changes the bill.
	const bill = latest && latest.revision === pinned.revision ? latest : pinned;
	const changed = bill !== latest;
	const [generation, setGeneration] = useState(0);
	const [file, setFile] = useState<File | null>(null);
	const [matching, setMatching] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const headingRef = useRef<HTMLHeadingElement>(null);
	const footerRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (generation) headingRef.current?.focus();
	}, [generation]);
	function reload() {
		if (!latest) return close();
		setPinned(latest);
		setFile(null);
		setMatching(false);
		setError("");
		setGeneration((n) => n + 1);
	}
	function failed(message: string, status?: number) {
		setError(message);
		setBusy(false);
		// Show the other person's change instead of asking for a manual reload.
		if (status === 409) router.refresh();
	}
	/** Work begun on an older revision must not be saved under the new one. */
	function blocked() {
		if (!changed) return false;
		footerRef.current?.querySelector<HTMLButtonElement>("[data-bill-recover]")?.focus();
		return true;
	}
	const {
		month,
		ruleId,
		revision,
		expense,
		invoice,
		actualAmountMinor,
		expectedAmountMinor,
		paidOn,
	} = bill;
	const ref = { month, ruleId, revision };
	const fileUrl = path + "/invoice?" + new URLSearchParams(ref);
	async function save(url: string, init: RequestInit, message: string) {
		if (busy || blocked()) return;
		setBusy(true);
		setError("");
		const response = await apiRequest(url, init);
		if (response.err) return failed(response.val.message, response.val.httpStatus);
		saved(message);
	}
	function change(input: BillChange, message: string) {
		return save(path, { method: "PATCH", body: JSON.stringify(input) }, message);
	}
	async function prepare() {
		if (busy || blocked()) return;
		setBusy(true);
		setError("");
		const response = await apiRequest<{ draftId: string }>(path + "/draft", {
			method: "POST",
			body: JSON.stringify(ref),
		});
		if (response.ok) return router.push(expenseDraftPath(response.val.draftId) + "/edit");
		failed(response.val.message, response.val.httpStatus);
	}
	function receive(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const data = new FormData(event.currentTarget);
		change(
			{
				...ref,
				action: "invoice",
				actualAmountMinor: Number(data.get("amount")),
				dueDate: String(data.get("dueDate")) || null,
			},
			"Boleta guardada.",
		);
	}
	function payment(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		change(
			{
				...ref,
				action: "payment",
				paidOn: String(new FormData(event.currentTarget).get("paidOn")),
			},
			"Pago al proveedor registrado.",
		);
	}
	function attach() {
		if (!file) return;
		save(
			fileUrl,
			{
				method: "PUT",
				body: file,
				headers: {
					"content-type": file.type,
					"x-receipt-filename": encodeURIComponent(file.name),
					"x-receipt-size": String(file.size),
				},
			},
			"Archivo guardado.",
		);
	}
	return (
		<Dialog
			title="Detalle de la cuenta"
			open
			onClose={() => {
				if (!busy) close();
			}}
		>
			<fieldset
				className="divide-line grid min-w-0 divide-y text-sm leading-6 [overflow-wrap:anywhere]"
				disabled={busy}
				key={generation}
			>
				<div className="pb-4">
					<h3 className="text-xl font-semibold" ref={headingRef} tabIndex={-1}>
						{bill.label}
					</h3>
					{bill.providerName && <p>{bill.providerName}</p>}
					{bill.customerReference && <p>N.º de cliente · {bill.customerReference}</p>}
					{bill.responsibleId && (
						<p>Responsable · {names.get(bill.responsibleId) ?? "Integrante (ya salió)"}</p>
					)}
					{bill.paymentUrl && (
						<a
							className={textLink}
							href={bill.paymentUrl}
							rel="noopener noreferrer"
							target="_blank"
						>
							Ir al sitio de pago <ExternalLink size={15} aria-hidden />
						</a>
					)}
				</div>
				<section className="pt-4">
					<h3 className="font-semibold">
						{actualAmountMinor === null
							? "Boleta por recibir"
							: "Boleta recibida · " + formatMoney(actualAmountMinor)}
					</h3>
					{expectedAmountMinor !== null && (
						<p className="text-ink-muted">Estimado · {formatMoney(expectedAmountMinor)}</p>
					)}
					{!changed && applied && (
						<p className="text-ink-muted">
							Último aviso usado · {formatMoney(applied.amountMinor)} de{" "}
							<bdi>{applied.clientName}</bdi> (conexión de{" "}
							<bdi>{names.get(applied.submitterId) ?? applied.submitter}</bdi>). Lo revisó{" "}
							<bdi>{names.get(applied.reviewerId) ?? applied.reviewer}</bdi> el{" "}
							{formatExpenseDate(santiagoDate(new Date(applied.reviewedAt)))}.
						</p>
					)}
					<p>
						{bill.dueDate ? "Vencimiento · " + formatExpenseDate(bill.dueDate) : "Sin vencimiento"}
					</p>
					{invoice && (
						<a href={fileUrl} target="_blank" rel="noopener" className={textLink}>
							<Paperclip className="shrink-0" size={16} aria-hidden />
							<span className="min-w-0">{invoice.filename}</span>
						</a>
					)}
					<details>
						<summary className={disclosure}>
							{actualAmountMinor === null ? "Registrar boleta" : "Corregir boleta"}
						</summary>
						<form className="grid min-w-0 gap-4 pb-4" onSubmit={receive}>
							<Field
								type="number"
								id="actual"
								name="amount"
								label="Monto de la boleta en CLP"
								inputMode="numeric"
								min={0}
								max={Number.MAX_SAFE_INTEGER}
								defaultValue={actualAmountMinor ?? ""}
								required
							/>
							<Field
								type="date"
								id="dueDate"
								name="dueDate"
								label="Fecha de vencimiento"
								defaultValue={bill.dueDate ?? ""}
								min="1000-01-01"
								max="9999-12-31"
							/>
							<Button type="submit">Guardar boleta</Button>
						</form>
					</details>
					{actualAmountMinor !== null && (
						<details>
							<summary className={disclosure}>
								{invoice ? "Cambiar o quitar archivo" : "Adjuntar archivo"}
							</summary>
							<div className="grid min-w-0 gap-3 pb-4">
								<AttachmentInput
									accept={RECEIPT_CONTENT_TYPES}
									disabled={busy}
									file={file}
									hint="JPG, PNG, WebP o PDF de hasta 10 MB."
									label="Archivo de la boleta"
									onChange={setFile}
									onClear={() => setFile(null)}
								/>
								<Button onClick={attach} disabled={!file}>
									{invoice ? "Reemplazar archivo" : "Guardar archivo"}
								</Button>
								{invoice && (
									<Button
										variant="secondary"
										onClick={() => save(fileUrl, { method: "DELETE" }, "Archivo eliminado.")}
									>
										Quitar archivo
									</Button>
								)}
							</div>
						</details>
					)}
				</section>
				<section className="pt-4">
					<h3 className="font-semibold">
						{paidOn ? "Proveedor pagado · " + formatExpenseDate(paidOn) : "Por pagar al proveedor"}
					</h3>
					<details>
						<summary className={disclosure}>
							{paidOn ? "Corregir pago" : "Marcar pago al proveedor"}
						</summary>
						<form className="grid min-w-0 gap-4 pb-4" onSubmit={payment}>
							<p className="text-ink-muted">
								Registra un pago que ya hiciste fuera de Depto. Esto no mueve dinero ni salda
								reembolsos.
							</p>
							<Field
								type="date"
								label="Fecha de pago"
								id="paidOn"
								name="paidOn"
								defaultValue={paidOn ?? today}
								min="1000-01-01"
								max={today}
								required
							/>
							<Button type="submit">Guardar pago</Button>
							{paidOn && (
								<Button
									variant="secondary"
									onClick={() =>
										change(
											{ ...ref, action: "payment", paidOn: null },
											"Pago marcado como pendiente.",
										)
									}
								>
									Dejar pago pendiente
								</Button>
							)}
						</form>
					</details>
				</section>
				<section className="pt-4">
					<h3 className="font-semibold">
						{expense
							? "Gasto vinculado"
							: bill.deletedExpenseId
								? "El gasto vinculado se eliminó"
								: bill.draft
									? "Gasto en preparación"
									: bill.charge
										? "Por acordar en una salida"
										: "Sin gasto vinculado"}
					</h3>
					{expense ? (
						<div>
							<Link className={textLink} href={"/expenses/" + expense.id}>
								{expense.name} · {formatMoney(expense.amountMinor, expense.currency)}
							</Link>
							<p>
								{formatExpenseDate(expense.expenseDate)} · Pagó{" "}
								{names.get(expense.payerId) ?? expense.payer}
							</p>
							{expense.changed && (
								<p className="text-pending-strong">
									El gasto cambió desde que lo vinculaste. Revisa si todavía corresponde.
								</p>
							)}
							{actualAmountMinor !== null && expense.amountMinor !== actualAmountMinor && (
								<p className="text-pending-strong">El monto difiere de la boleta.</p>
							)}
							<p className="mt-2">
								Reembolsado con transferencias ·{" "}
								{formatMoney(expense.reimbursedMinor - expense.settledMinor, expense.currency)}
							</p>
							{expense.settledMinor > 0 && (
								<p>
									Descontado por acuerdos · {formatMoney(expense.settledMinor, expense.currency)}
								</p>
							)}
							<p>Por reembolsar · {formatMoney(expense.remainingMinor, expense.currency)}</p>
							{expense.changed && (
								<Button
									variant="secondary"
									className="mt-2"
									onClick={() =>
										change(
											{ ...ref, action: "link", expenseId: expense.id, version: expense.version },
											"Vínculo confirmado.",
										)
									}
								>
									Confirmar vínculo
								</Button>
							)}
						</div>
					) : bill.deletedExpenseId ? (
						<p className="text-ink-muted">
							Puedes restaurarlo desde los gastos eliminados, o desvincularlo para usar otro.
						</p>
					) : bill.draft ? (
						<BillDraftDetail
							bill={bill}
							names={names}
							release={() => change({ ...ref, action: "unlink" }, "Borrador separado.")}
							viewerId={viewerId}
						/>
					) : bill.charge ? (
						<BillChargeDetail bill={bill} names={names} />
					) : (
						<BillProposalDetail bill={bill} names={names} prepare={prepare} />
					)}
					{bill.draft || bill.charge ? null : expense || bill.deletedExpenseId ? (
						<details>
							<summary tabIndex={0} className={disclosure}>
								Desvincular gasto
							</summary>
							<p className="mb-3">
								Solo se quitará el vínculo. El gasto, sus reembolsos y el pago al proveedor se
								mantienen.
							</p>
							<Button
								variant="secondary"
								onClick={() => change({ ...ref, action: "unlink" }, "Gasto desvinculado.")}
							>
								Confirmar desvinculación
							</Button>
						</details>
					) : (
						<details onToggle={(event) => setMatching(event.currentTarget.open)}>
							<summary className={disclosure}>Buscar gasto ya registrado</summary>
							{matching && (
								<Candidates
									bill={bill}
									names={names}
									link={(expenseId, version) =>
										change({ ...ref, action: "link", expenseId, version }, "Gasto vinculado.")
									}
								/>
							)}
						</details>
					)}
				</section>
			</fieldset>
			<div
				ref={footerRef}
				className={
					"bg-paper sticky bottom-0 grid gap-2 text-sm" + (busy || error || changed ? " py-3" : "")
				}
			>
				<p role="status" className={changed && !busy ? "text-pending-strong" : undefined}>
					{busy
						? "Guardando…"
						: !changed
							? ""
							: latest
								? "Alguien cambió esta cuenta. Lo que no guardaste no se aplicará a la versión nueva."
								: "Esta cuenta ya no está en este mes."}
				</p>
				{!busy && error && (
					<p role="alert" className="text-danger">
						{error}
					</p>
				)}
				{changed && (
					<Button
						variant="secondary"
						className="justify-self-start"
						disabled={busy}
						onClick={reload}
						data-bill-recover
					>
						{latest ? "Ver la versión actual" : "Cerrar"}
					</Button>
				)}
			</div>
		</Dialog>
	);
}
