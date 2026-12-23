import { Skeleton } from "@/components/ui/skeleton";

export default function NotificationsLoading() {
	return (
		<main className="px-4 py-7 sm:px-7 lg:px-12 lg:py-11">
			<div className="mx-auto max-w-3xl">
				<Skeleton className="h-4 w-36" />
				<Skeleton className="mt-4 h-12 w-80 max-w-full" />
				<Skeleton className="mt-4 h-6 w-full max-w-2xl" />
				<Skeleton className="mt-8 h-[46rem] rounded-3xl" />
			</div>
		</main>
	);
}
