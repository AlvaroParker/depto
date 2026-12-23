"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { ApiResult } from "@/lib/api/client";
import type { ApiError } from "@/lib/types/api";

/**
 * Runs one request at a time and refreshes the page after it. When something changed first, the
 * page also refreshes, so the message always sits next to current data.
 */
export function useRequest() {
	const router = useRouter();
	const [error, setError] = useState<ApiError | null>(null);
	const [pending, startTransition] = useTransition();
	return {
		clear: () => setError(null),
		error,
		pending,
		run<T>(request: () => Promise<ApiResult<T>>, onDone?: (value: T) => void, refresh = true) {
			setError(null);
			startTransition(async () => {
				const result = await request();
				startTransition(() => {
					if (result.ok) onDone?.(result.val);
					else setError(result.val);
					if (refresh && (result.ok || result.val.code === "DEPARTURE_CHANGED")) router.refresh();
				});
			});
		},
	};
}
