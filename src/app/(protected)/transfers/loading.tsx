import { Skeleton } from "@/components/ui/skeleton";

export default function Loading() {
	return (
		<main
			aria-busy="true"
			aria-label="Cargando"
			className="mx-auto max-w-3xl px-4 py-7 sm:px-7 sm:py-10"
		>
			<Skeleton className="h-11 w-36" />
			<Skeleton className="mt-4 h-10 w-72 max-w-full" />
			<Skeleton className="mt-4 h-5 w-full max-w-xl" />
			<Skeleton className="mt-7 h-96 w-full rounded-[1.75rem]" />
		</main>
	);
}
