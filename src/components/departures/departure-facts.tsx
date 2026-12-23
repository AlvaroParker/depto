import { CancelDeparture } from "@/components/departures/cancel-departure";
import { DepartureDayForm } from "@/components/departures/departure-day-form";
import { disclosure, nameOf, type Names, panel } from "@/components/departures/parts";
import type { Departure, DepartureEvent } from "@/lib/types/departure";
import { formatExpenseDate as date } from "@/lib/util/format";
import { santiagoDay } from "@/lib/util/monthly-statement";

interface DepartureFactsProps {
	accessEndedAt: string | null;
	canManage: boolean;
	departure: Departure | null;
	events: DepartureEvent[];
	former: boolean;
	names: Names;
}

/**
 * The day someone left and the day they lost access are different facts, so they are always shown
 * apart. Neither one is guessed when nobody recorded it.
 */
export function DepartureFacts({
	accessEndedAt,
	canManage,
	departure,
	events,
	former,
	names,
}: DepartureFactsProps) {
	const own = names.subjectId === names.viewerId;
	const person = { id: names.subjectId, name: nameOf(names, names.subjectId) };
	const form = (
		<DepartureDayForm
			current={departure ?? undefined}
			former={former}
			key={departure?.version ?? 0}
			people={[person]}
			viewerId={names.viewerId}
		/>
	);
	const describe = ({ action, actorId, afterOn, beforeOn }: DepartureEvent) => {
		const me = actorId === names.viewerId;
		if (action === "cancelled") return me ? "descartaste la salida" : "descartó la salida";
		if (action === "opened") return `${me ? "indicaste" : "indicó"} el ${date(afterOn!)}`;
		return `${me ? "cambiaste" : "cambió"} el día del ${date(beforeOn!)} al ${date(afterOn!)}`;
	};
	return (
		<div className={`${panel} mt-5 py-4`}>
			<dl className="grid gap-x-8 gap-y-3 sm:grid-cols-2">
				<div>
					<dt className="text-ink-muted">Último día en la casa</dt>
					<dd className="text-base font-semibold">
						{departure ? date(departure.departureOn) : "Nadie lo ha indicado"}
					</dd>
				</div>
				<div>
					<dt className="text-ink-muted">Acceso a la casa</dt>
					<dd className="text-base font-semibold">
						{accessEndedAt
							? `Terminó el ${date(santiagoDay(accessEndedAt))}`
							: departure?.returned
								? "Terminó, sin fecha registrada"
								: former
									? "Terminó"
									: "Sigue activo"}
						{departure?.returned ? ". Después volvió a entrar." : ""}
					</dd>
				</div>
			</dl>
			{departure && !departure.returned && !departure.cancelledAt ? (
				<p className="text-ink-muted mt-3 max-w-prose">
					El último día solo sirve para repartir cuentas.{" "}
					{former || accessEndedAt
						? "Lo pendiente se puede seguir revisando y pagando sin acceso a la casa."
						: "El acceso termina aparte, al salir de la casa, y lo pendiente se puede revisar y pagar después."}
				</p>
			) : null}
			{!canManage || departure?.returned || departure?.cancelledAt ? null : departure ? (
				<details className="mt-2">
					<summary className={disclosure}>Cambiar el día</summary>
					<p className="text-ink-muted mb-4 max-w-prose">
						Las cuentas que aún no se acuerdan usarán el nuevo día y habrá que proponerlas de nuevo.
						Lo ya acordado no cambia.
					</p>
					{form}
					{former || accessEndedAt ? null : (
						<div className="mt-2 -ml-4">
							<CancelDeparture id={departure.id} own={own} version={departure.version} />
						</div>
					)}
				</details>
			) : (
				<div className="border-line mt-4 border-t pt-4">{form}</div>
			)}
			{events.length > 1 ? (
				<details>
					<summary className={disclosure}>Historial del día de salida</summary>
					<ul className="grid gap-1 pb-2">
						{events.map((event) => (
							<li key={event.id}>
								{date(santiagoDay(event.at))} · {nameOf(names, event.actorId)} {describe(event)}
							</li>
						))}
					</ul>
				</details>
			) : null}
		</div>
	);
}
