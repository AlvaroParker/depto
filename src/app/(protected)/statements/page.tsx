import { ArrowLeft, ChevronLeft, ChevronRight } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { StatementBalances, StatementMovements } from "@/components/statements/monthly-statement";
import { StatementContents } from "@/components/statements/statement-position";
import { requireHouseholdPage } from "@/lib/auth/page";
import {
	getMonthlyStatement,
	InconsistentStatementCreditor,
	UnsupportedStatementCurrency,
} from "@/lib/db/monthly-statement";
import { santiagoDay, StatementMonth } from "@/lib/util/monthly-statement";

export const metadata: Metadata = { title: "Estado de cuenta" };

function MonthNavigation({ month }: { month: string }) {
	const date = new Date(month + "-01T00:00:00Z");
	const adjacent = (offset: number) => {
		const next = new Date(date);
		next.setUTCMonth(date.getUTCMonth() + offset);
		return "/statements?month=" + next.toISOString().slice(0, 7);
	};
	const arrow =
		"grid size-11 place-items-center rounded-full text-accent-strong hover:bg-accent/10 focus-visible:outline-accent";
	return (
		<nav
			aria-label="Mes del estado de cuenta"
			className="border-line-strong bg-paper flex w-full max-w-xs items-center justify-between rounded-full border p-0.5"
		>
			{month === "1000-01" ? (
				<span className="size-11" />
			) : (
				<Link aria-label="Mes anterior" className={arrow} href={adjacent(-1)} scroll={false}>
					<ChevronLeft aria-hidden size={20} />
				</Link>
			)}
			<time
				dateTime={month}
				aria-live="polite"
				className="text-center font-semibold first-letter:uppercase"
			>
				{date.toLocaleDateString("es-CL", { month: "long", year: "numeric", timeZone: "UTC" })}
			</time>
			{month === "9999-12" ? (
				<span className="size-11" />
			) : (
				<Link aria-label="Mes siguiente" className={arrow} href={adjacent(1)} scroll={false}>
					<ChevronRight aria-hidden size={20} />
				</Link>
			)}
		</nav>
	);
}

export default async function StatementsPage({
	searchParams,
}: {
	searchParams: Promise<{ month?: string | string[] }>;
}) {
	const { actor } = await requireHouseholdPage();
	const current = santiagoDay(new Date()).slice(0, 7);
	const parsed = StatementMonth.safeParse((await searchParams).month ?? current);
	if (!parsed.success) redirect("/statements");
	const month = parsed.data;
	const result = await getMonthlyStatement(actor, month);
	const mismatch = result.err && result.val.cause instanceof InconsistentStatementCreditor;
	if (result.err && !mismatch && !(result.val.cause instanceof UnsupportedStatementCurrency))
		throw new Error("Could not load monthly statement.");
	if (result.ok && !result.val) redirect("/households");
	const statement = result.ok ? result.val : null;
	return (
		<main className="mx-auto max-w-5xl px-4 pt-3 pb-10 text-sm leading-6 [overflow-wrap:anywhere] sm:px-7 sm:pt-6 lg:px-10 max-lg:[&_a]:scroll-mb-28 max-lg:[&_summary]:scroll-mb-28">
			<div className="text-ink-muted flex items-center justify-between">
				<Link className="hover:text-ink inline-flex min-h-11 items-center gap-2" href="/">
					<ArrowLeft aria-hidden size={16} />
					Resumen
				</Link>
				{/* It stays in place on the current month, so following it does not lose the focus. */}
				<Link
					aria-current={month === current ? "page" : undefined}
					className="text-accent-strong aria-[current]:text-ink-muted inline-flex min-h-11 items-center font-semibold hover:underline aria-[current]:font-normal"
					href="/statements"
					scroll={false}
				>
					Mes actual
				</Link>
			</div>
			<header className="mt-2 flex flex-wrap items-center justify-between gap-4">
				<h1 className="font-display text-4xl font-semibold tracking-[-0.03em] sm:text-5xl">
					Estado de cuenta
				</h1>
				<MonthNavigation month={month} />
			</header>
			{statement ? (
				<StatementContents key={month}>
					<p className="text-ink-muted mt-4">
						Usamos los datos de hoy. Las correcciones cambian los meses anteriores.
					</p>
					<StatementBalances statement={statement} />
					<StatementMovements statement={statement} />
				</StatementContents>
			) : (
				<p className="text-ink-muted mt-4" role="alert">
					{mismatch
						? "Una parte indica que se le debe a otra persona distinta de quien pagó el gasto. No podemos calcular el saldo con certeza."
						: "Hay gastos en otra moneda. Para no sumarlos como pesos chilenos, no mostramos este estado de cuenta."}{" "}
					Revisa los registros originales con quien administra la casa.
				</p>
			)}
		</main>
	);
}
