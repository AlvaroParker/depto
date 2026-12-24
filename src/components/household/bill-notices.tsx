"use client";

import { ChevronRight } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { apiRequest } from "@/lib/api/client";
import type { ApiError } from "@/lib/types/api";
import type {
	BillNoticesInbox,
	BillObservation,
	BillObservationReview,
} from "@/lib/types/bill-observations";
import { BillMonth, type BillInbox, type MonthlyBill } from "@/lib/types/household-bills";
import { formatDateTime, formatExpenseDate, formatMoney, formatMonth } from "@/lib/util/format";

/** What the bill already leads to. Saving a boleta never corrects it, so the person has to. */
function routeNote({ charge, draft, expense }: MonthlyBill) {
	if (expense)
		return `El gasto vinculado de ${formatMoney(expense.amountMinor, expense.currency)} no cambiará. Revisa después si todavía corresponde.`;
	if (draft)
		return "Ya hay un gasto en preparación. El borrador no cambiará. Revisa su monto antes de publicarlo.";
	if (charge)
		return "Esta cuenta se está acordando en una salida. La propuesta no cambiará. Revísala después de guardar.";
	return null;
}

function Review({
	notice,
	inbox,
	close,
	saved,
}: {
	notice: BillObservation;
	inbox: BillInbox;
	close: () => void;
	saved: (message: string) => void;
}) {
	const [month, setMonth] = useState(notice.month ?? inbox.month);
	const [remote, setRemote] = useState<BillInbox | null>(null);
	const [loadError, setLoadError] = useState("");
	const [selected, setSelected] = useState<MonthlyBill | null>(null);
	const [discard, setDiscard] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<ApiError | null>(null);
	const errorRef = useRef<HTMLParagraphElement>(null);
	useEffect(() => {
		if (error) errorRef.current?.focus();
	}, [error]);
	const { previous } = notice;
	const differentTarget =
		previous &&
		selected &&
		(previous.month !== selected.month || previous.ruleId !== selected.ruleId);
	const bills =
		month === inbox.month ? inbox.bills : remote?.month === month ? remote.bills : undefined;
	const valid = BillMonth.safeParse(month).success;
	useEffect(() => {
		if (!valid || month === inbox.month) return;
		const controller = new AbortController();
		apiRequest<BillInbox>("/api/household-bills?month=" + month, {
			signal: controller.signal,
		}).then((result) => {
			if (controller.signal.aborted) return;
			if (result.err) setLoadError(result.val.message);
			else setRemote(result.val);
		});
		return () => controller.abort();
	}, [month, inbox.month, valid]);

	async function submit(review: BillObservationReview) {
		if (busy) return;
		setBusy(true);
		setError(null);
		const result = await apiRequest("/api/household-bills/observations", {
			method: "PATCH",
			body: JSON.stringify(review),
		});
		if (result.err) {
			setBusy(false);
			setError(result.val);
			return;
		}
		saved(
			review.action === "dismiss"
				? "Aviso descartado."
				: "Boleta guardada en " + formatMonth(review.month) + ".",
		);
	}
	const stale = error?.code === "STALE_REVIEW";
	return (
		<Dialog
			title="Revisar aviso de boleta"
			open
			onClose={() => {
				if (!busy) close();
			}}
		>
			<form
				className="grid min-w-0 gap-4 text-sm leading-6 [overflow-wrap:anywhere]"
				onSubmit={(event) => {
					event.preventDefault();
					if (discard) void submit({ action: "dismiss", observationId: notice.id });
					else if (selected) {
						if (differentTarget && !new FormData(event.currentTarget).has("acknowledgePrevious"))
							return;
						void submit({
							action: "apply",
							observationId: notice.id,
							month: selected.month,
							ruleId: selected.ruleId,
							revision: selected.revision,
							replaceInvoice: selected.actualAmountMinor !== null,
							acknowledgePrevious: differentTarget
								? { month: previous.month, ruleId: previous.ruleId }
								: undefined,
						});
					}
				}}
			>
				<div className="border-line border-b pb-4">
					<div className="flex flex-wrap items-baseline justify-between gap-x-3 text-lg font-semibold">
						<bdi>{notice.providerName}</bdi>
						<span>{formatMoney(notice.amountMinor)}</span>
					</div>
					{notice.reference && (
						<p>
							Referencia · <bdi>{notice.reference}</bdi>
						</p>
					)}
					<p>
						{notice.dueDate
							? "Vencimiento · " + formatExpenseDate(notice.dueDate)
							: "Sin fecha de vencimiento en el aviso"}
					</p>
					<p className="text-ink-muted mt-2">
						<bdi>{notice.clientName}</bdi> · Conexión de <bdi>{notice.submitter}</bdi>
					</p>
					<p className="text-ink-muted">
						{formatDateTime(notice.receivedAt)}
						{notice.version > 1 && " · Corrección " + (notice.version - 1)}
					</p>
					{previous && (
						<p className="mt-2 font-medium">
							Última versión aplicada en <bdi>{previous.label}</bdi> · {formatMonth(previous.month)}
						</p>
					)}
				</div>
				{error && (
					<p className="text-danger" role="alert" tabIndex={-1} ref={errorRef}>
						{error.message}
					</p>
				)}
				{stale ? (
					<Button onClick={() => saved("")}>Actualizar lista</Button>
				) : (
					<fieldset disabled={busy} className="grid min-w-0 gap-4">
						{discard ? (
							<>
								<p>¿Descartar este aviso para toda la casa? Las cuentas quedarán como están.</p>
								<Button type="submit" variant="danger">
									Confirmar descarte
								</Button>
								<Button variant="secondary" onClick={() => setDiscard(false)}>
									Volver al aviso
								</Button>
							</>
						) : (
							<>
								<Field
									id="notice-month"
									label="Mes de facturación"
									type="month"
									min="1000-01"
									max="9999-12"
									required
									value={month}
									hint={
										notice.month
											? "Mes informado · " + formatMonth(notice.month)
											: "El aviso no indica el mes. Confirma a cuál corresponde."
									}
									onChange={(event) => {
										setMonth(event.target.value);
										setRemote(null);
										setSelected(null);
										setLoadError("");
									}}
								/>
								{!valid ? (
									<p>Elige un mes para buscar la cuenta.</p>
								) : loadError ? (
									<p role="alert" className="text-danger">
										{loadError}
									</p>
								) : !bills ? (
									<p role="status">Buscando cuentas…</p>
								) : !bills.length ? (
									<p>
										No hay cuentas para este mes. Prueba con otro mes o pide que se cree una regla
										en Casa.
									</p>
								) : (
									<fieldset className="grid min-w-0">
										<legend className="font-semibold">
											Elige la cuenta de {formatMonth(month)}
										</legend>
										{bills.map((b) => {
											const amount = b.actualAmountMinor ?? b.expectedAmountMinor;
											return (
												<label
													key={b.ruleId}
													className="border-line flex min-h-12 cursor-pointer items-start gap-3 border-b py-3"
												>
													<input
														type="radio"
														name="bill"
														required
														className="accent-accent mt-1 size-4 shrink-0"
														checked={selected?.ruleId === b.ruleId}
														onChange={() => setSelected(b)}
													/>
													<span className="grid min-w-0">
														<strong>{b.label}</strong>
														{b.providerName && <span>{b.providerName}</span>}
														{b.customerReference && (
															<span>N.º de cliente · {b.customerReference}</span>
														)}
														<span className="text-ink-muted">
															{amount === null
																? "Sin monto"
																: (b.actualAmountMinor === null
																		? "Estimado "
																		: "Boleta guardada ") + formatMoney(amount)}
															{b.dueDate && " · " + formatExpenseDate(b.dueDate)}
														</span>
													</span>
												</label>
											);
										})}
									</fieldset>
								)}
								{differentTarget && (
									<label
										key={"target-" + selected.revision}
										className="flex min-h-11 cursor-pointer items-start gap-3 font-medium"
									>
										<input
											className="accent-accent mt-1 size-4 shrink-0"
											type="checkbox"
											name="acknowledgePrevious"
											required
										/>
										<span>
											Guardar también en <bdi>{selected.label}</bdi> de{" "}
											{formatMonth(selected.month)}. La boleta de <bdi>{previous.label}</bdi> de{" "}
											{formatMonth(previous.month)} seguirá allí. Podría quedar duplicada.
										</span>
									</label>
								)}
								{selected?.actualAmountMinor != null && (
									<label
										key={selected.revision}
										className="flex min-h-11 cursor-pointer items-start gap-3 font-medium"
									>
										<input
											className="accent-accent mt-1 size-4 shrink-0"
											type="checkbox"
											required
										/>
										<span>
											Reemplazar la boleta de {formatMoney(selected.actualAmountMinor)} por la de{" "}
											{formatMoney(notice.amountMinor)}.
											{selected.invoice && " Se conserva el archivo adjunto."}
										</span>
									</label>
								)}
								{selected && routeNote(selected) && <p>{routeNote(selected)}</p>}
								<p className="text-ink-muted">
									{notice.dueDate
										? "Se guardarán el monto y el vencimiento."
										: "Se guardará el monto y se conservará el vencimiento actual."}{" "}
									No se registrarán gastos ni pagos.
								</p>
								<Button type="submit" disabled={!selected}>
									{busy ? "Guardando…" : "Guardar boleta"}
								</Button>
								<Button variant="ghost" onClick={() => setDiscard(true)}>
									Descartar aviso
								</Button>
							</>
						)}
					</fieldset>
				)}
			</form>
		</Dialog>
	);
}

export function BillNotices({
	inbox,
	names,
	observations,
	pending,
	saved,
}: {
	inbox: BillInbox;
	names: ReadonlyMap<string, string>;
	observations: BillNoticesInbox | null;
	pending: boolean;
	saved: (message: string) => void;
}) {
	const [notice, setNotice] = useState<BillObservation | null>(null);
	if (!observations)
		return (
			<div className="mt-6 flex flex-wrap items-center gap-3 text-sm">
				<p role="alert">No pudimos cargar los avisos de boletas.</p>
				<Button variant="secondary" disabled={pending} onClick={() => saved("")}>
					Reintentar
				</Button>
			</div>
		);
	if (!observations.items.length) return null;
	return (
		<section className="mt-8" aria-labelledby="avisos">
			<h2 id="avisos" tabIndex={-1} className="font-display scroll-mt-8 text-2xl font-semibold">
				Avisos por revisar
			</h2>
			<p className="text-ink-muted mt-1 text-sm">
				De todos los meses. Revisa cada aviso antes de guardar la boleta.
			</p>
			<ul className="border-line divide-line mt-3 divide-y border-y">
				{observations.items.map((o) => (
					<li key={o.id}>
						<button
							type="button"
							disabled={pending}
							onClick={() =>
								setNotice({ ...o, submitter: names.get(o.submitterId) ?? o.submitter })
							}
							className="hover:bg-paper-strong/60 focus-visible:outline-accent relative flex w-full min-w-0 scroll-mb-28 flex-wrap items-center justify-between gap-x-4 gap-y-1 py-4 pr-10 pl-4 text-left [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:-outline-offset-2 sm:pr-12 sm:pl-6"
						>
							<span className="min-w-0 grow basis-32 font-semibold">
								<bdi>{o.providerName}</bdi>
								{o.version > 1 && " · Corrección"}
							</span>
							<span className="text-ink-muted order-last basis-full text-sm">
								<bdi>{o.clientName}</bdi> · {o.month ? formatMonth(o.month) : "Sin mes informado"}
							</span>
							<span className="font-semibold">{formatMoney(o.amountMinor)}</span>
							<ChevronRight
								aria-hidden
								className="text-ink-muted absolute right-3 sm:right-5"
								size={19}
							/>
						</button>
					</li>
				))}
			</ul>
			{observations.more && (
				<p className="text-ink-muted mt-3 text-sm">
					Se muestran los 20 avisos más antiguos. Al revisarlos aparecerán los siguientes.
				</p>
			)}
			{notice && (
				<Review
					notice={notice}
					inbox={inbox}
					close={() => setNotice(null)}
					saved={(message) => {
						setNotice(null);
						saved(message);
						requestAnimationFrame(() => document.getElementById("bill-status")?.focus());
					}}
				/>
			)}
		</section>
	);
}
