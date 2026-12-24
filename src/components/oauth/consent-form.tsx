import type { HouseholdSummary } from "@/lib/types/household";

interface ConsentFormProps {
	clientName: string;
	fields: Record<string, string>;
	households: HouseholdSummary[];
	/** Null when the choice is ambiguous: the person must pick a household explicitly. */
	selectedHouseholdId: string | null;
	scopes: string[];
}

const scopeLabels: Record<string, string> = {
	"drafts:read": "Ver tus borradores, incluso los privados, y los compartidos en la casa",
	"drafts:write":
		"Crear, editar, compartir y descartar borradores. Para publicarlos también necesita permiso para crear gastos",
	"bills:observe":
		"Enviar avisos de boletas para que la casa los revise. Este permiso no permite ver gastos ni registrar pagos o reembolsos.",
	"expenses:read": "Ver gastos, saldos, comprobantes y participantes",
	"expenses:write": "Crear y modificar gastos y comprobantes",
	"reimbursements:write": "Cambiar pagos, montos abiertos y comprobantes",
	offline_access: "Mantener la conexión cuando no estés usando la aplicación",
};

export function ConsentForm({
	clientName,
	fields,
	households,
	selectedHouseholdId,
	scopes,
}: ConsentFormProps) {
	const single = households.length === 1 ? households[0] : null;
	return (
		<main className="bg-canvas text-ink min-h-screen px-4 py-7 sm:px-5 sm:py-12">
			<section
				aria-labelledby="consent-title"
				className="border-line bg-paper mx-auto max-w-lg rounded-3xl border p-5 shadow-sm sm:p-7"
			>
				<p className="text-accent-strong text-xs font-bold tracking-[0.18em] uppercase">
					Conexión segura
				</p>
				<h1
					id="consent-title"
					className="font-display mt-2 max-w-full text-3xl font-semibold [overflow-wrap:anywhere]"
				>
					¿Conectar {clientName}?
				</h1>
				<p className="text-ink-muted mt-3">
					Esta aplicación solicita permiso para actuar en tu nombre. Puedes desconectarla en
					cualquier momento desde Ajustes.
				</p>
				<p className="text-ink-muted mt-4 text-sm">
					Registro de la aplicación:{" "}
					<code className="text-ink font-mono break-all" translate="no">
						{fields.client_id}
					</code>
				</p>
				<p className="text-ink-muted mt-1 text-xs">
					Otra aplicación puede usar el mismo nombre. Este código público las distingue y también
					aparece en Ajustes.
				</p>
				<h2 className="mt-6 text-sm font-bold">Permisos solicitados</h2>
				<ul className="mt-3 space-y-2 text-sm">
					{scopes.map((scope) => (
						<li className="border-line rounded-xl border px-4 py-3" key={scope}>
							{scopeLabels[scope] ?? scope}
						</li>
					))}
				</ul>
				<form action="/oauth/authorize/decision" className="mt-7" method="post">
					{Object.entries(fields).map(([name, value]) => (
						<input key={name} name={name} type="hidden" value={value} />
					))}
					{single ? (
						<>
							<input name="household_id" type="hidden" value={single.id} />
							<p className="text-ink-muted text-sm [overflow-wrap:anywhere]">
								La conexión trabajará solo con la casa{" "}
								<strong className="text-ink">{single.name}</strong>.
							</p>
						</>
					) : (
						<fieldset>
							<legend className="text-sm font-bold">Casa que podrá usar la aplicación</legend>
							<p className="text-ink-muted mt-1 text-xs">
								La conexión quedará ligada a esta casa, aunque después cambies de casa en el
								navegador.
							</p>
							<div className="mt-3 grid gap-2">
								{households.map((household) => (
									<label
										className="border-line has-[:checked]:border-accent has-[:checked]:bg-accent/5 flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border px-4 py-3 text-sm"
										key={household.id}
									>
										<input
											className="accent-accent size-4 shrink-0"
											defaultChecked={household.id === selectedHouseholdId}
											name="household_id"
											required
											type="radio"
											value={household.id}
										/>
										<span className="[overflow-wrap:anywhere]">{household.name}</span>
									</label>
								))}
							</div>
						</fieldset>
					)}
					<div className="mt-6 flex flex-col gap-3 sm:flex-row">
						<button
							className="bg-accent text-accent-foreground focus-visible:ring-accent max-w-full rounded-xl px-5 py-3 font-bold [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-offset-2"
							name="decision"
							type="submit"
							value="approve"
						>
							Permitir conexión
						</button>
						<button
							className="border-line focus-visible:ring-accent max-w-full rounded-xl border px-5 py-3 font-bold [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-offset-2"
							formNoValidate
							name="decision"
							type="submit"
							value="deny"
						>
							Cancelar
						</button>
					</div>
				</form>
			</section>
		</main>
	);
}
