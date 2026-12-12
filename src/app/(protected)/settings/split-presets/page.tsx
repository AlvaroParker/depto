import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { PresetManagement } from "@/components/settings/preset-management";
import { requireHouseholdPage } from "@/lib/auth/page";
import { canManageHousehold } from "@/lib/const/roles";
import { listExpenseKinds } from "@/lib/db/expense-kinds";
import { readPresetCatalog } from "@/lib/db/split-presets";

export const metadata: Metadata = { title: "Divisiones guardadas" };

export default async function PresetsPage() {
	const { actor } = await requireHouseholdPage();
	if (!canManageHousehold(actor.householdRole)) redirect("/settings");
	const [catalog, kinds] = await Promise.all([
		readPresetCatalog(actor),
		listExpenseKinds(actor.householdId),
	]);
	if (catalog.err || kinds.err) throw new Error("Could not load split presets.");
	return (
		<main className="mx-auto max-w-3xl px-4 py-7 [overflow-wrap:anywhere] sm:px-7 sm:py-10">
			<Link
				className="text-ink-muted hover:text-ink inline-flex min-h-11 items-center text-sm"
				href="/settings"
			>
				← Volver a ajustes
			</Link>
			<h1 className="font-display mt-5 text-4xl font-semibold tracking-[-0.03em]">
				Divisiones guardadas
			</h1>
			<p className="text-ink-muted mt-3 leading-6 text-pretty">
				Toda la casa puede aplicarlas al agregar o editar un gasto. Cambiarlas no modifica los
				gastos anteriores.
			</p>
			<PresetManagement catalog={catalog.val} kinds={kinds.val} />
		</main>
	);
}
