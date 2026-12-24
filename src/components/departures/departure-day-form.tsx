"use client";

import { useRouter } from "next/navigation";
import { type FormEvent, useState } from "react";
import { ErrorMessage } from "@/components/departures/parts";
import { useRequest } from "@/components/departures/use-request";
import { Button } from "@/components/ui/button";
import { Field, SelectField } from "@/components/ui/field";
import { setDeparture } from "@/lib/api/departures";

interface DepartureDayFormProps {
	current?: { id: string; departureOn: string; version: number };
	former?: boolean;
	/** Opens the departure once its day is stated. */
	opensDeparture?: boolean;
	people: { id: string; name: string }[];
	viewerId: string;
}

/** States the last day in the household. It is a fact for the accounts: it never ends access. */
export function DepartureDayForm({
	current,
	former = false,
	opensDeparture = false,
	people,
	viewerId,
}: DepartureDayFormProps) {
	const router = useRouter();
	const { clear, error, pending, run } = useRequest();
	const [participantId, setParticipantId] = useState(people[0].id);
	const [missing, setMissing] = useState(false);
	const own = participantId === viewerId;
	const fieldError = missing ? "Elige el día." : error?.errors?.departureOn?.[0];

	function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const day = String(new FormData(event.currentTarget).get("departureOn"));
		setMissing(!day);
		if (!day) return;
		run(
			() =>
				setDeparture(
					{ former, participantId },
					{ departureId: current?.id, departureOn: day, version: current?.version ?? null },
				),
			({ departure }) => {
				if (opensDeparture) router.push(`/departures/${encodeURIComponent(departure.id)}`);
			},
		);
	}

	return (
		<form className="grid gap-4" noValidate onSubmit={submit}>
			<div className="grid gap-4 sm:grid-cols-2 sm:items-start">
				{people.length > 1 ? (
					<SelectField
						disabled={pending}
						id="departure-person"
						label="¿Quién sale?"
						onChange={(event) => setParticipantId(event.target.value)}
						value={participantId}
					>
						{people.map(({ id, name }) => (
							<option key={id} value={id}>
								{id === viewerId ? `${name} (tú)` : name}
							</option>
						))}
					</SelectField>
				) : null}
				{/* Uncontrolled, so a day chosen before the page finishes loading is not lost. */}
				<Field
					key={current ? `${current.id}:${current.version}` : "new"}
					defaultValue={current?.departureOn}
					disabled={pending}
					error={fieldError}
					hint="Ese día también cuenta."
					id="departure-day"
					label={own ? "Tu último día en la casa" : "Su último día en la casa"}
					name="departureOn"
					onChange={() => {
						setMissing(false);
						clear();
					}}
					required
					type="date"
				/>
			</div>
			{error && !error.errors ? <ErrorMessage>{error.message}</ErrorMessage> : null}
			<div>
				<Button disabled={pending} type="submit">
					{pending ? "Guardando…" : current ? "Cambiar el día" : "Guardar el día"}
				</Button>
			</div>
		</form>
	);
}
