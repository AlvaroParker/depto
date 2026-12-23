import { ArrowRight, CircleAlert, ExternalLink, FileCheck2 } from "lucide-react";
import Link from "next/link";
import { draftReceiptUrl } from "@/lib/api/expense-drafts";
import {
	type DraftErrors,
	type ExpenseDraft,
	type ExpenseDraftReview,
	expenseDraftPath,
} from "@/lib/types/expense-draft";
import { formatMoney } from "@/lib/util/format";
import { summarizeProduct } from "@/lib/util/product-measure";
import { isCharge } from "@/lib/util/receipt-lines";

/** Where the editor shows each problem. Anything else opens the editor at the top. */
const editorAnchors: Record<string, string> = {
	amountMinor: "amountMinor",
	description: "description",
	expenseDate: "expenseDate",
	folio: "folio",
	initialPaidParticipantIds: "initialPaidParticipantIds",
	itemization: "itemization",
	kindId: "kindId",
	merchantName: "merchantName",
	merchantRut: "merchantRut",
	name: "name",
	paidByParticipantId: "paidByParticipantId",
	participantIds: "participantIds",
	receiptType: "receiptType",
	shareAllocations: "shareAllocations",
	splitMode: "splitMode",
};

const splitLabels = {
	custom: "Montos específicos",
	equal: "Partes iguales",
	open: "Cuenta abierta: cada persona puede ajustar su parte después",
};

function MissingData({ draftId, errors }: { draftId: string; errors: DraftErrors }) {
	const problems = Object.entries(errors).flatMap(([field, messages]) =>
		messages.map((message) => ({ field, message })),
	);
	return (
		<ul className="divide-line divide-y">
			{problems.map(({ field, message }) => (
				<li key={`${field}-${message}`}>
					<Link
						className="group hover:text-accent-strong flex min-h-12 items-center gap-3 py-3 text-sm transition"
						href={`${expenseDraftPath(draftId)}/edit${editorAnchors[field] ? `#${editorAnchors[field]}` : ""}`}
					>
						<CircleAlert aria-hidden className="text-pending-strong shrink-0" size={18} />
						<span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{message}</span>
						<ArrowRight
							aria-hidden
							className="text-ink-faint group-hover:text-accent-strong shrink-0 transition"
							size={17}
						/>
					</Link>
				</li>
			))}
		</ul>
	);
}

function SplitPreview({
	draft,
	names,
	review,
}: {
	draft: ExpenseDraft;
	names: ReadonlyMap<string, string>;
	review: Extract<ExpenseDraftReview, { ready: true }>;
}) {
	const payerId = draft.content.paidByParticipantId;
	return (
		<ul className="divide-line divide-y">
			{review.shares.map((share) => (
				<li
					className="flex min-h-14 items-center justify-between gap-4 py-3"
					key={share.participant.id}
				>
					<span className="min-w-0">
						<strong className="block text-sm [overflow-wrap:anywhere]">
							{names.get(share.participant.id) ?? share.participant.name}
						</strong>
						<span className="text-ink-muted text-xs">
							{share.participant.id === payerId
								? "Pagó el gasto"
								: share.shareAmountMinor === 0
									? "Sin monto asignado"
									: share.status === "paid"
										? "Ya pagó su parte"
										: "Quedará pendiente"}
						</span>
					</span>
					<strong className="font-display shrink-0 text-lg">
						{formatMoney(share.shareAmountMinor)}
					</strong>
				</li>
			))}
		</ul>
	);
}

function ReceiptLines({
	draft,
	names,
}: {
	draft: ExpenseDraft;
	names: ReadonlyMap<string, string>;
}) {
	const { itemization } = draft.content;
	if (!itemization || itemization.items.length === 0) return null;
	return (
		<section aria-labelledby="lines-title">
			<h2 className="font-display text-2xl font-semibold" id="lines-title">
				Líneas de la boleta
			</h2>
			{draft.content.merchantName ? (
				<p className="text-ink-muted mt-1 text-sm [overflow-wrap:anywhere]">
					{draft.content.merchantName}
				</p>
			) : null}
			<ul className="divide-line border-line mt-3 divide-y border-y">
				{itemization.items.map((item, index) => (
					<li
						className="flex items-start justify-between gap-4 py-3 text-sm"
						key={item.id ?? index}
					>
						<span className="min-w-0">
							<span className="block font-medium [overflow-wrap:anywhere]">
								{item.label || "Línea sin nombre"}
							</span>
							<span className="text-ink-muted block text-xs leading-5 [overflow-wrap:anywhere]">
								{isCharge(item) ? "Cargo · " : null}
								{(item.participantIds ?? draft.content.participantIds)
									.map((id) => names.get(id) ?? "Persona no disponible")
									.join(", ") || "Nadie asignado"}
							</span>
							{item.originalAmountMinor !== undefined || item.lineDiscountMinor != null ? (
								<span className="text-ink-muted block text-xs leading-5">
									Precio{" "}
									{item.originalAmountMinor == null
										? "sin indicar"
										: formatMoney(item.originalAmountMinor)}
									, descuento{" "}
									{item.lineDiscountMinor == null
										? "sin indicar"
										: formatMoney(item.lineDiscountMinor)}
								</span>
							) : null}
							{!isCharge(item) && summarizeProduct(item.product) ? (
								<span className="text-ink-muted block text-xs leading-5 [overflow-wrap:anywhere]">
									{summarizeProduct(item.product)}
								</span>
							) : null}
						</span>
						<span className="shrink-0 tabular-nums">
							{item.netAmountMinor === null ? "Sin monto" : formatMoney(item.netAmountMinor)}
						</span>
					</li>
				))}
				{itemization.discountMinor ? (
					<li className="flex justify-between gap-4 py-3 text-sm">
						<span>Descuento de la boleta</span>
						<span className="tabular-nums">−{formatMoney(itemization.discountMinor)}</span>
					</li>
				) : null}
			</ul>
		</section>
	);
}

export function DraftSummary({
	draft,
	names,
	review,
}: {
	draft: ExpenseDraft;
	names: ReadonlyMap<string, string>;
	review: ExpenseDraftReview;
}) {
	return (
		<div className="grid min-w-0 gap-9">
			<section aria-labelledby="review-title">
				<h2 className="font-display text-2xl font-semibold" id="review-title">
					{review.ready ? "Así quedará dividido" : "Lo que falta"}
				</h2>
				{draft.content.merchantName ? (
					<p className="mt-1 text-sm [overflow-wrap:anywhere]">
						Comercio: {draft.content.merchantName}
					</p>
				) : null}
				{draft.content.merchantRut || draft.content.receiptType || draft.content.folio ? (
					<dl className="mt-3 grid gap-1 text-sm [overflow-wrap:anywhere]">
						{[
							["RUT del comercio", draft.content.merchantRut],
							["Tipo de documento", draft.content.receiptType],
							["Folio", draft.content.folio],
						].map(
							([label, value]) =>
								value && (
									<div className="flex flex-wrap gap-x-2" key={label}>
										<dt className="text-ink-muted">{label}</dt>
										<dd className="min-w-0 font-medium">{value}</dd>
									</div>
								),
						)}
					</dl>
				) : null}
				{review.ready ? (
					<p className="text-ink-muted mt-1 text-sm">
						{draft.content.itemization
							? "Según las líneas de la boleta"
							: splitLabels[draft.content.splitMode]}
					</p>
				) : null}
				<div className="border-line mt-3 border-y">
					{review.ready ? (
						<SplitPreview draft={draft} names={names} review={review} />
					) : (
						<MissingData draftId={draft.id} errors={review.errors} />
					)}
				</div>
				{review.ready && draft.content.initialPaidParticipantIds.length > 0 ? (
					<p className="text-ink-muted mt-3 text-sm leading-6">
						Al publicar, cada parte marcada como pagada registrará una transferencia nueva. Si ya
						anotaste un pago,{" "}
						<Link
							className="text-accent-strong font-semibold underline underline-offset-2"
							href={`${expenseDraftPath(draft.id)}/edit#initialPaidParticipantIds`}
						>
							quita la marca
						</Link>{" "}
						para evitar duplicarlo. El saldo a favor se descuenta automáticamente.
					</p>
				) : null}
			</section>
			<ReceiptLines draft={draft} names={names} />
			<section aria-labelledby="receipt-title">
				<h2 className="font-display text-2xl font-semibold" id="receipt-title">
					Comprobante
				</h2>
				{draft.receipt ? (
					<a
						className="text-accent-strong mt-1 inline-flex min-h-11 max-w-full items-center gap-2 text-sm font-semibold"
						href={draftReceiptUrl(draft.id)}
						rel="noreferrer"
						target="_blank"
					>
						<FileCheck2 aria-hidden className="shrink-0" size={18} />
						<span className="min-w-0 [overflow-wrap:anywhere]">Ver {draft.receipt.filename}</span>
						<ExternalLink aria-hidden className="shrink-0" size={14} />
					</a>
				) : (
					<p className="text-ink-muted mt-1 text-sm leading-6">
						Sin comprobante. Es opcional y puedes adjuntarlo al{" "}
						<Link
							className="text-accent-strong font-semibold underline underline-offset-2"
							href={`${expenseDraftPath(draft.id)}/edit#receipt`}
						>
							editar el borrador
						</Link>
						.
					</p>
				)}
			</section>
		</div>
	);
}
