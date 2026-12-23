"use client";

import Link from "next/link";
import { ExternalLink, Paperclip } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { AttachmentInput } from "@/components/ui/attachment-input";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { apiRequest } from "@/lib/api/client";
import { RECEIPT_CONTENT_TYPES } from "@/lib/const/receipts";
import type {
	BillCandidates,
	BillChange,
	BillInbox,
	MonthlyBill,
} from "@/lib/types/household-bills";
import { formatExpenseDate, formatMoney } from "@/lib/util/format";
import { participantName } from "@/lib/types/household-bills";
import { expenseDraftPath } from "@/lib/types/expense-draft";
import {
	BillChargeDetail,
	BillDraftDetail,
	BillProposalDetail,
	disclosure,
	textLink,
} from "./bill-proposal";

const path = "/api/household-bills";

function Candidates({
	bill,
	link,
}: {
	bill: MonthlyBill;
	link: (id: string, version: number) => void;
}) {
	const [month, setMonth] = useState(bill.paidOn?.slice(0, 7) ?? bill.month);
	const [page, setPage] = useState(1);
	const [result, setResult] = useState<BillCandidates | null>(null);
	const [error, setError] = useState("");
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
				else setResult(response.val);
			},
		);
		return () => controller.abort();
	}, [month, page, bill.month, bill.ruleId]);
	function move(value: string, nextPage: number) {
		if (!value || (month === value && page === nextPage)) return;
		setResult(null);
		setError("");
		setMonth(value);
		setPage(nextPage);
	}
	function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const expenseId = new FormData(event.currentTarget).get("expense");
		const selected = result?.expenses.find((e) => e.id === expenseId);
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
			{error ? (
				<p className="text-danger" role="alert">
					{error}
				</p>
			) : !result ? (
				<p role="status">Buscando gastos…</p>
			) : result.expenses.length === 0 ? (
				<p>No hay gastos en ese mes.</p>
			) : (
				<>
					<fieldset aria-label="Gastos disponibles" className="divide-line min-w-0 divide-y">
						{result.expenses.map((e) => (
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
										{formatExpenseDate(e.expenseDate)} · {e.payer}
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
					{(page > 1 || result.more) && (
						<div className="flex flex-wrap gap-2">
							<Button
								variant="secondary"
								disabled={page === 1}
								onClick={() => move(month, page - 1)}
							>
								Anterior
							</Button>
							<Button
								variant="secondary"
								disabled={!result.more}
								onClick={() => move(month, page + 1)}
							>
								Siguiente
							</Button>
						</div>
					)}
					<Button
						type="submit"
						disabled={result.expenses.every((e) => e.linked || e.currency !== "CLP")}
					>
						Vincular gasto
					</Button>
				</>
			)}
		</form>
	);
}

export function BillDetail({
	bill,
	inbox,
	today,
	viewerId,
	close,
	saved,
}: {
	bill: MonthlyBill;
	inbox: BillInbox;
	today: string;
	viewerId: string;
	close: () => void;
	saved: (message: string) => void;
}) {
	const router = useRouter();
	const [file, setFile] = useState<File | null>(null);
	const [matching, setMatching] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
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
		if (busy) return;
		setBusy(true);
		setError("");
		const response = await apiRequest(url, init);
		if (response.err) {
			setError(response.val.message);
			setBusy(false);
			return;
		}
		saved(message);
	}
	function change(input: BillChange, message: string) {
		return save(path, { method: "PATCH", body: JSON.stringify(input) }, message);
	}
	async function prepare() {
		if (busy) return;
		setBusy(true);
		setError("");
		const response = await apiRequest<{ draftId: string }>(path + "/draft", {
			method: "POST",
			body: JSON.stringify(ref),
		});
		if (response.ok) return router.push(expenseDraftPath(response.val.draftId) + "/edit");
		setError(response.val.message);
		setBusy(false);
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
			>
				<div className="pb-4">
					<h3 className="text-xl font-semibold">{bill.label}</h3>
					{bill.providerName && <p>{bill.providerName}</p>}
					{bill.customerReference && <p>N.º de cliente · {bill.customerReference}</p>}
					{bill.responsibleId && <p>Responsable · {participantName(inbox, bill.responsibleId)}</p>}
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
								{formatExpenseDate(expense.expenseDate)} · Pagó {expense.payer}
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
							release={() => change({ ...ref, action: "unlink" }, "Borrador separado.")}
							viewerId={viewerId}
						/>
					) : bill.charge ? (
						<BillChargeDetail bill={bill} inbox={inbox} />
					) : (
						<BillProposalDetail bill={bill} inbox={inbox} prepare={prepare} />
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
									link={(expenseId, version) =>
										change({ ...ref, action: "link", expenseId, version }, "Gasto vinculado.")
									}
								/>
							)}
						</details>
					)}
				</section>
			</fieldset>
			{(busy || error) && (
				<div className="bg-paper sticky bottom-0 py-3 text-sm">
					{busy ? (
						<p role="status">Guardando…</p>
					) : (
						<p role="alert" className="text-danger">
							{error}
						</p>
					)}
				</div>
			)}
		</Dialog>
	);
}
