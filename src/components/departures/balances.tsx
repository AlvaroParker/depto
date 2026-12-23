import Link from "next/link";
import {
	heading,
	linkStyle,
	nameOf,
	type Names,
	panel,
	toName,
} from "@/components/departures/parts";
import { type Recipient, TransferForm } from "@/components/departures/transfer-form";
import { Badge } from "@/components/ui/badge";
import type { DepartureAccounts, AccountLine } from "@/lib/types/departure";
import {
	expenseCountLabel,
	formatExpenseDate as date,
	formatMoney as money,
} from "@/lib/util/format";

interface BalancesProps {
	departureOn: string | null;
	/** Expenses are only linked for people who can open them. */
	linksExpenses: boolean;
	names: Names;
	accounts: DepartureAccounts;
	/**
	 * Set only for someone who left: current members pay from their own dashboard. maxDay is today in
	 * Chile, the latest day a transfer can have.
	 */
	transferFrom?: { maxDay: string; participantId: string };
}

const sum = (lines: AccountLine[]) =>
	lines.reduce((total, { remainingMinor }) => total + remainingMinor, 0);

const isForeign = ({ currency }: AccountLine) => currency !== "CLP";

/** What is open with each person. Opposite directions are listed apart and never netted. */
export function Balances({
	departureOn,
	linksExpenses,
	names,
	accounts,
	transferFrom,
}: BalancesProps) {
	const { subjectId, viewerId } = names;
	const own = subjectId === viewerId;
	const open = accounts.lines.filter(({ remainingMinor }) => remainingMinor > 0);
	const directions = [
		{
			mine: "debtorId",
			other: "creditorId",
			title: own ? "Debes" : "Debe",
			tone: "text-accent-strong",
		},
		{
			mine: "creditorId",
			other: "debtorId",
			title: own ? "Te deben" : "Le deben",
			tone: "text-positive-strong",
		},
	] as const;
	return (
		<section aria-labelledby="balances-title" className="mt-8">
			<h2 className={heading} id="balances-title">
				Lo que queda pendiente
			</h2>
			{open.length === 0 ? (
				<p className="text-ink-muted mt-2 max-w-prose">
					{own ? "No debes nada y nadie te debe." : "No debe nada y nadie le debe."} Si falta una
					cuenta por llegar o un ajuste, propónelo más abajo.
				</p>
			) : (
				<div className="mt-4 grid gap-4 md:grid-cols-2 md:items-start">
					{directions.map(({ mine, other, title, tone }) => {
						const lines = open.filter((line) => line[mine] === subjectId);
						const pesos = lines.filter((line) => !isForeign(line));
						// Amounts in different currencies are never added up.
						const groups = Map.groupBy(lines, (line) => `${line[other]}\n${line.currency}`);
						return (
							<div className={panel} key={mine}>
								<h3 className="flex items-baseline justify-between gap-4 py-4 text-base">
									<span className="font-semibold">{title}</span>
									<strong
										className={`font-display shrink-0 text-2xl whitespace-nowrap ${pesos.length ? tone : "text-ink-muted"}`}
									>
										{money(sum(pesos))}
									</strong>
								</h3>
								{[...groups].map(([key, owed]) => {
									const { [other]: id, currency } = owed[0];
									// No payment in pesos can tell what it would do to a debt in another currency.
									const mixed = accounts.lines.some(
										(line) =>
											isForeign(line) &&
											line.remainingMinor > 0 &&
											(line.debtorId === id || line.creditorId === id),
									);
									return (
										<div className="border-line border-t py-4" key={key}>
											<div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
												<p className="min-w-0 flex-1 basis-32 font-semibold [overflow-wrap:anywhere]">
													{mine === "debtorId" ? toName(names, id) : nameOf(names, id)}
												</p>
												<strong className="shrink-0 whitespace-nowrap">
													{money(sum(owed), currency)}
												</strong>
											</div>
											<details>
												<summary className="text-accent-strong cursor-pointer py-2 font-semibold">
													{expenseCountLabel(owed.length)}
												</summary>
												<ul className="divide-line divide-y">
													{owed.map((line) => (
														<Line
															departureOn={departureOn}
															key={line.shareId}
															line={line}
															linked={linksExpenses}
															shareLabel={line.debtorId === viewerId ? "Tu parte" : "Su parte"}
														/>
													))}
												</ul>
											</details>
											{transferFrom && mine === "debtorId" && mixed ? (
												<p className="text-ink-muted">
													No se puede registrar una transferencia aquí mientras haya gastos
													pendientes en otra moneda entre ustedes.
												</p>
											) : transferFrom && mine === "debtorId" ? (
												<TransferForm
													availableMinor={accounts.transfers
														.filter(
															({ creditorId, debtorId }) =>
																creditorId === id && debtorId === subjectId,
														)
														.reduce((total, { unappliedMinor }) => total + unappliedMinor, 0)}
													maxDay={transferFrom.maxDay}
													owedMinor={sum(owed)}
													participantId={transferFrom.participantId}
													recipient={{ id, name: nameOf(names, id) } satisfies Recipient}
												/>
											) : null}
										</div>
									);
								})}
								{lines.length === 0 ? (
									<p className="border-line text-ink-muted border-t py-4">Nada pendiente.</p>
								) : null}
							</div>
						);
					})}
				</div>
			)}
			{open.some(isForeign) ? (
				<p className="text-ink-muted mt-3 max-w-prose">
					Los totales solo suman pesos chilenos. Los gastos en otra moneda se muestran aparte, con
					su monto original.
				</p>
			) : null}
			{!transferFrom && own && open.length ? (
				<p className="text-ink-muted mt-3">
					Mientras estés en la casa, paga y registra desde{" "}
					<Link className={linkStyle} href="/">
						tu resumen
					</Link>
					.
				</p>
			) : null}
		</section>
	);
}

function Line({
	departureOn,
	line,
	linked,
	shareLabel,
}: {
	departureOn: string | null;
	line: AccountLine;
	linked: boolean;
	shareLabel: string;
}) {
	const { currency } = line;
	return (
		<li className="flex items-start justify-between gap-4 py-3">
			<div className="min-w-0">
				{linked ? (
					<Link
						className="decoration-line-strong hover:decoration-accent font-semibold underline underline-offset-4"
						href={`/expenses/${encodeURIComponent(line.expenseId)}`}
						prefetch={false}
					>
						{line.name}
					</Link>
				) : (
					<p className="font-semibold">{line.name}</p>
				)}
				<p className="text-ink-muted">
					{date(line.expenseDate)} · Total {money(line.totalMinor, currency)} · {shareLabel}{" "}
					{money(line.shareMinor, currency)}
					{line.paidMinor > 0 ? ` · Pagado ${money(line.paidMinor, currency)}` : ""}
					{line.settledMinor > 0
						? ` · Descontado por un acuerdo ${money(line.settledMinor, currency)}`
						: ""}
				</p>
				{line.chargeId ? (
					<Badge className="mt-1">Acordado en la salida</Badge>
				) : departureOn && line.expenseDate > departureOn ? (
					<Badge className="mt-1" tone="pending">
						Posterior a la salida
					</Badge>
				) : null}
			</div>
			<span className="shrink-0 font-semibold whitespace-nowrap">
				{money(line.remainingMinor, currency)}
			</span>
		</li>
	);
}
