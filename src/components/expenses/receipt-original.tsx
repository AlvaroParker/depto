"use client";

import { ExternalLink, ZoomIn, ZoomOut } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/util/cn";

/** The receipt being copied: a file just chosen, or the one already stored at `url`. */
export interface ReceiptOriginal {
	contentType: string;
	filename: string;
	source: File | string;
}

function useSourceUrl(source: File | string): string | null {
	const [local, setLocal] = useState<{ file: File; url: string } | null>(null);
	useEffect(() => {
		if (typeof source === "string") return;
		const url = URL.createObjectURL(source);
		// The address only exists in the browser, so it cannot be computed while rendering.
		// eslint-disable-next-line react-hooks/set-state-in-effect
		setLocal({ file: source, url });
		return () => URL.revokeObjectURL(url);
	}, [source]);
	if (typeof source === "string") return source;
	return local?.file === source ? local.url : null;
}

/** How far someone had gone through an original, so opening it again continues from there. */
export interface OriginalPlace {
	left: number;
	of: File | string;
	top: number;
	zoomed: boolean;
}

/** A stored file carries a version in its address that changes without the file changing. */
function originalKey({ filename, source }: ReceiptOriginal): File | string {
	return typeof source === "string" ? `${source.split("?")[0]} ${filename}` : source;
}

export function ReceiptOriginalView({
	className,
	onMove,
	original,
	place,
}: {
	className?: string;
	onMove?: (place: OriginalPlace) => void;
	original: ReceiptOriginal;
	place?: OriginalPlace;
}) {
	const url = useSourceUrl(original.source);
	const viewport = useRef<HTMLDivElement>(null);
	const [zoomed, setZoomed] = useState(place?.of === originalKey(original) && place.zoomed);
	const [failed, setFailed] = useState<string | null>(null);
	const isPdf = original.contentType === "application/pdf";
	// Many phones cannot show a PDF inside a page. They still open it on its own.
	const canShow =
		failed !== url && (!isPdf || (typeof navigator !== "undefined" && navigator.pdfViewerEnabled));

	function remember(zoom: boolean) {
		if (!viewport.current) return;
		const { scrollLeft: left, scrollTop: top } = viewport.current;
		onMove?.({ left, of: originalKey(original), top, zoomed: zoom });
	}

	// Before the image has loaded there is nothing to scroll.
	function resume() {
		if (place?.of !== originalKey(original)) return;
		viewport.current?.scrollTo({ behavior: "instant", left: place.left, top: place.top });
	}

	return (
		<div className={cn("flex min-h-0 min-w-0 flex-col", className)}>
			<div className="flex min-h-11 items-center gap-1">
				<p className="text-ink-muted min-w-0 flex-1 truncate text-xs" title={original.filename}>
					{original.filename}
				</p>
				{isPdf ? null : (
					<Button
						aria-label={zoomed ? "Ajustar al ancho" : "Ampliar original"}
						className="size-11 shrink-0 p-0"
						onClick={() => {
							setZoomed(!zoomed);
							remember(!zoomed);
						}}
						title={zoomed ? "Ajustar al ancho" : "Ampliar"}
						variant="ghost"
					>
						{zoomed ? <ZoomOut aria-hidden size={18} /> : <ZoomIn aria-hidden size={18} />}
					</Button>
				)}
				{url ? (
					<a
						aria-label="Abrir original en otra pestaña"
						className="text-ink-muted hover:bg-ink/6 hover:text-ink focus-visible:outline-ink grid size-11 shrink-0 place-items-center rounded-full transition focus-visible:outline-2"
						href={url}
						rel="noreferrer"
						target="_blank"
						title="Abrir en otra pestaña"
					>
						<ExternalLink aria-hidden size={17} />
					</a>
				) : null}
			</div>
			{!url ? null : !canShow ? (
				<p className="border-line text-ink-muted rounded-xl border border-dashed p-4 text-sm leading-6">
					No podemos mostrar este archivo aquí.{" "}
					<a
						className="text-accent-strong font-semibold underline underline-offset-2"
						href={url}
						rel="noreferrer"
						target="_blank"
					>
						Ábrelo en otra pestaña
					</a>
					.
				</p>
			) : isPdf ? (
				<iframe
					className="border-line min-h-[60dvh] w-full flex-1 rounded-xl border bg-white"
					src={url}
					title={`Original: ${original.filename}`}
				/>
			) : (
				<div
					aria-label={`Original: ${original.filename}`}
					className="border-line focus-visible:outline-accent min-h-0 flex-1 overflow-auto overscroll-contain rounded-xl border bg-white focus-visible:outline-2"
					onScroll={() => remember(zoomed)}
					ref={viewport}
					role="region"
					tabIndex={0}
				>
					{/* A private file behind the session, or one that only exists in this browser. */}
					{/* eslint-disable-next-line @next/next/no-img-element */}
					<img
						alt="Boleta original"
						className={cn("block h-auto max-w-none", zoomed ? "w-[200%]" : "w-full")}
						onError={() => setFailed(url)}
						onLoad={resume}
						src={url}
					/>
				</div>
			)}
		</div>
	);
}
