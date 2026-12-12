"use client";

import { useEffect, useRef } from "react";

/** Wait until the form is enabled again before returning to a rejected field. */
export function useInvalidFieldFocus(pending: boolean, errors: unknown) {
	const form = useRef<HTMLFormElement>(null);
	useEffect(() => {
		if (pending || !errors) return;
		form.current?.querySelector<HTMLElement>('[aria-invalid="true"]:enabled')?.focus();
	}, [pending, errors]);
	return form;
}
