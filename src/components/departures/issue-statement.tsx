"use client";

import { ErrorMessage } from "@/components/departures/parts";
import { useRequest } from "@/components/departures/use-request";
import { Button } from "@/components/ui/button";
import { type DepartureScope, issueStatement } from "@/lib/api/departures";

export function IssueStatement({
	issued,
	reviewToken,
	scope,
}: {
	issued: boolean;
	reviewToken: string;
	scope: DepartureScope;
}) {
	const { error, pending, run } = useRequest();
	return (
		<div className="mt-3 grid justify-items-start gap-3">
			<Button
				disabled={pending}
				onClick={() => run(() => issueStatement(scope, reviewToken))}
				variant="secondary"
			>
				{pending ? "Guardando…" : issued ? "Guardar otro estado final" : "Guardar estado final"}
			</Button>
			{error ? <ErrorMessage>{error.message}</ErrorMessage> : null}
		</div>
	);
}
