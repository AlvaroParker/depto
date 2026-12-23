import Link from "next/link";
import { Button } from "@/components/ui/button";
import { expenseDraftPath } from "@/lib/types/expense-draft";
import {
	type BillDeparture,
	type BillInbox,
	type MonthlyBill,
	participantName,
} from "@/lib/types/household-bills";
import { formatExpenseDate, formatMoney } from "@/lib/util/format";

export const textLink =
	"text-accent-strong inline-flex min-h-10 max-w-full items-center gap-2 font-medium underline underline-offset-4 hover:decoration-2";
export const disclosure = "cursor-pointer py-3 font-semibold hover:underline underline-offset-4";

interface BillRouteProps {
	bill: MonthlyBill;
	inbox: BillInbox;
}

/** The page of a departure, ready to prorate this bill there. */
function departureHref({ month, ruleId }: MonthlyBill, departureId: string) {
	const params = new URLSearchParams({ month, rule: ruleId });
	return `/departures/${encodeURIComponent(departureId)}?${params}`;
}

/** How the bill would be divided, and the two ways of turning it into an expense. */
export function BillProposalDetail({
	bill,
	inbox,
	prepare,
}: BillRouteProps & { prepare: () => void }) {
	const { actualAmountMinor, departures, division, proposal } = bill;
	const { amountMinor, basis, participantIds, problem, shares } = proposal;
	const ready = Boolean(actualAmountMinor);
	// There is nothing to prorate in a boleta of $0.
	const offered = actualAmountMinor === 0 ? [] : departures;
	const included = offered.filter((d) => participantIds.includes(d.participantId));
	// The rule may have changed after someone left, and only people know whether they used it.
	const others = offered.filter((d) => !included.includes(d));
	const departureLink = ({ departureOn, id, participantId }: BillDeparture) => (
		<p key={id}>
			El último día de {participantName(inbox, participantId)} es el{" "}
			{formatExpenseDate(departureOn)}.{" "}
			<Link className={textLink} href={departureHref(bill, id)}>
				{ready ? "Repartir por días" : "Anotar como cuenta por llegar"} en la salida de{" "}
				{inbox.participants.find((p) => p.id === participantId)?.name}
			</Link>
		</p>
	);
	return (
		<>
			<h4 className="mt-2 font-medium">
				{basis === "actual"
					? `División propuesta de la boleta · ${formatMoney(amountMinor!)}`
					: basis === "expected"
						? `División estimada · ${formatMoney(amountMinor!)}`
						: "División propuesta"}
			</h4>
			<p className="text-ink-muted">
				{division ? `División guardada «${division.name}».` : "Partes iguales."}
				{basis === "expected" ? " Cambiará con el monto de la boleta." : ""}
			</p>
			{shares.length ? (
				<ul className="my-1">
					{shares.map(({ participantId, shareAmountMinor }) => (
						<li className="flex items-baseline justify-between gap-4" key={participantId}>
							<span className="min-w-0">{participantName(inbox, participantId)}</span>
							<span className="shrink-0 font-semibold whitespace-nowrap">
								{formatMoney(shareAmountMinor)}
							</span>
						</li>
					))}
				</ul>
			) : (
				<p>{participantIds.map((id) => participantName(inbox, id)).join(", ")}</p>
			)}
			{problem && (
				<p className="text-pending-strong">
					{problem.message}{" "}
					{problem.kind === "departure" && included.length
						? "Reparte la cuenta por días en su salida o divídela a mano."
						: "Tendrás que dividir el gasto a mano."}
				</p>
			)}
			{included.map(departureLink)}
			{others.length ? (
				<details>
					<summary className={disclosure}>Incluir a alguien que salió</summary>
					{others.map(departureLink)}
				</details>
			) : null}
			{ready ? (
				<div className="mt-3 grid gap-2">
					<Button onClick={prepare} variant={problem ? "secondary" : "primary"}>
						{problem ? "Preparar gasto y dividir a mano" : "Preparar gasto"}
					</Button>
					<p className="text-ink-muted">
						Abre un borrador con estos datos. Solo tú lo verás hasta que lo compartas o publiques.
						Al publicarlo, el gasto queda vinculado a esta cuenta.
					</p>
				</div>
			) : (
				<p className="text-ink-muted">
					{actualAmountMinor === 0
						? "La boleta es de $0. No hay un gasto que registrar."
						: "Registra la boleta para preparar el gasto."}
				</p>
			)}
		</>
	);
}

/** Someone is already preparing the expense, so nobody else has to. */
export function BillDraftDetail({
	bill,
	release,
	viewerId,
}: Pick<BillRouteProps, "bill"> & { release: () => void; viewerId: string }) {
	const draft = bill.draft!;
	const own = draft.createdBy.id === viewerId;
	return (
		<>
			<p>
				{own ? "Estás" : `${draft.createdBy.name} está`} preparando el gasto en un borrador. Se
				vinculará a esta cuenta al publicarlo.
			</p>
			{own || draft.visibility === "household" ? (
				<Link className={textLink} href={`${expenseDraftPath(draft.id)}${own ? "/edit" : ""}`}>
					{own ? "Continuar borrador" : "Ver borrador"}
				</Link>
			) : (
				<p className="text-ink-muted">El borrador es privado.</p>
			)}
			<details>
				<summary className={disclosure}>Separar el borrador</summary>
				<p className="mb-3">
					La cuenta quedará libre para preparar o vincular otro gasto. El borrador no se borra, pero
					ya no se vinculará al publicarlo.
				</p>
				<Button onClick={release} variant="secondary">
					Confirmar separación
				</Button>
			</details>
		</>
	);
}

/** People are agreeing on the bill in a departure. The agreement creates the expense. */
export function BillChargeDetail({ bill, inbox }: BillRouteProps) {
	const { departureId, departingId, pendingCount, state, totalMinor } = bill.charge!;
	const { actualAmountMinor } = bill;
	const different = totalMinor !== null && totalMinor !== actualAmountMinor;
	return (
		<>
			<p>
				{state === "expected"
					? actualAmountMinor === null
						? "Anotada como cuenta por llegar. No tiene un reparto todavía."
						: actualAmountMinor === 0
							? "La boleta llegó en $0. Puedes descartar la cuenta pendiente en la salida."
							: "Ya llegó la boleta. Falta proponer el reparto."
					: state === "outdated"
						? "Se canceló la salida o cambió el último día. Revisen la propuesta."
						: `Propuesta de ${formatMoney(totalMinor!)}. ${
								pendingCount === 1
									? "Falta que acepte 1 persona."
									: `Falta que acepten ${pendingCount} personas.`
							}`}
			</p>
			{different && (
				<p className="text-pending-strong">
					El monto de la propuesta difiere de la boleta. Corrígela antes de aceptarla.
				</p>
			)}
			<p className="text-ink-muted">
				El gasto se crea y se vincula cuando todas las personas incluidas aceptan. Para usar otro
				gasto, retiren primero la propuesta.
			</p>
			<Link className={textLink} href={departureHref(bill, departureId)}>
				Ver la salida de {participantName(inbox, departingId)}
			</Link>
		</>
	);
}
