import { Skeleton } from "@/components/ui/skeleton";

/** The title, month and balances take the same place here as in the statement. */
export default function StatementLoading() {
	return (
		<main
			aria-busy="true"
			aria-label="Cargando el estado de cuenta"
			className="mx-auto max-w-5xl px-4 pt-3 pb-10 sm:px-7 sm:pt-6 lg:px-10"
		>
			<Skeleton className="h-11 w-28" />
			<div className="mt-2 flex flex-wrap items-center justify-between gap-4">
				<Skeleton className="h-10 w-72 max-w-full sm:h-12" />
				<Skeleton className="h-12 w-full max-w-xs rounded-full" />
			</div>
			<Skeleton className="mt-4 h-6 w-full max-w-lg" />
			<Skeleton className="mt-5 h-72 rounded-2xl" />
			<div className="mt-8 grid gap-7 md:grid-cols-2 md:gap-10">
				<Skeleton className="h-44" />
				<Skeleton className="h-44" />
			</div>
		</main>
	);
}
