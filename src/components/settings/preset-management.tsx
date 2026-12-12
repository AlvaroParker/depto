"use client";

import { Plus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useEffectEvent, useRef, useState, useTransition } from "react";
import { PresetEditor } from "@/components/settings/preset-editor";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { apiRequest } from "@/lib/api/client";
import { foldText } from "@/lib/db/text-fold";
import {
	type PresetCatalog,
	presetRuleLabel,
	type SplitPreset,
	type SplitPresetInput,
	splitMethods,
	unavailableMembers,
} from "@/lib/split-presets";
import type { ExpenseKind } from "@/lib/types/expense-kind";
import { participantNames } from "@/lib/util/participant-names";

interface ManagementProps {
	catalog: PresetCatalog;
	kinds: ExpenseKind[];
}

type ListCheck = { message: string; attemptedName?: string };

export function PresetManagement({ catalog: loaded, kinds }: ManagementProps) {
	const router = useRouter();
	const [recovered, setRecovered] = useState<{ from: PresetCatalog; catalog: PresetCatalog }>();
	const catalog = recovered?.from === loaded ? recovered.catalog : loaded;
	const [editor, setEditor] = useState<{ preset?: SplitPreset; deleting?: boolean } | null>(null);
	const [pending, startTransition] = useTransition();
	const [checking, setChecking] = useState(false);
	const [error, setError] = useState<{ message: string; retry?: ListCheck } | null>(null);
	const [status, setStatus] = useState("");
	const [confirming, setConfirming] = useState(false);
	const dirty = useRef(false);
	const content = useRef<HTMLDivElement>(null);
	const deleteAlert = useRef<HTMLParagraphElement>(null);
	const statusRef = useRef<HTMLParagraphElement>(null);
	const current = catalog.presets.find((p) => p.id === editor?.preset?.id);
	const names = participantNames(catalog.people);

	// A retry after a lost response can confirm that the deletion already took effect.
	if (editor?.deleting && !current) {
		setEditor(null);
		setError(null);
		setStatus("La división ya no está guardada.");
	}

	function show(next: typeof editor) {
		if (pending) return;
		dirty.current = false;
		setConfirming(false);
		setEditor(next);
		setError(null);
		setStatus("");
	}

	/** Escape, the backdrop and the close button. Only an explicit choice discards what was written. */
	function dismiss() {
		if (pending) return;
		if (dirty.current) setConfirming(true);
		else show(null);
	}

	const onEscape = useEffectEvent(() => (confirming ? setConfirming(false) : dismiss()));
	const onForcedClose = useEffectEvent((dialog: HTMLDialogElement) => {
		if (dialog.open) return;
		dialog.showModal();
		dismiss();
	});
	const open = Boolean(editor);
	useEffect(() => {
		const dialog = content.current?.closest("dialog");
		if (!open || !dialog) return;
		// Cancelling the key itself keeps the browser from closing the dialog on a second Escape.
		function onKeyDown(event: KeyboardEvent) {
			if (event.key !== "Escape" || event.isComposing) return;
			event.preventDefault();
			onEscape();
		}
		// A phone's Back gesture can still close it without asking. The edits are kept, so ask then.
		const onClose = () => onForcedClose(dialog);
		dialog.addEventListener("keydown", onKeyDown);
		dialog.addEventListener("close", onClose);
		return () => {
			dialog.removeEventListener("keydown", onKeyDown);
			dialog.removeEventListener("close", onClose);
		};
	}, [open]);

	useEffect(() => {
		if (error) deleteAlert.current?.focus();
	}, [error]);

	// Deleting also removes the button that opened the dialog.
	useEffect(() => {
		if (status && document.activeElement === document.body) statusRef.current?.focus();
	}, [catalog, status]);

	// A full navigation during an outage can discard the form. Refresh only the list,
	// checking the original name even if the person has edited it in the meantime.
	async function checkList(check: ListCheck) {
		setChecking(true);
		const list = await apiRequest<PresetCatalog>("/api/split-presets", {
			cache: "no-store",
			signal: AbortSignal.timeout(8000),
		});
		setChecking(false);
		if (list.err || !Array.isArray(list.val?.presets)) {
			const reason =
				list.err && (list.val.httpStatus === 401 || list.val.httpStatus === 403)
					? list.val.message
					: "No se pudo consultar la lista.";
			setError({ message: `${check.message} ${reason}`, retry: check });
			return;
		}
		setRecovered({ from: loaded, catalog: list.val });
		const name = check.attemptedName;
		if (!name) {
			setError({ message: check.message });
			return;
		}
		const saved = list.val.presets.find((item) => foldText(item.name) === foldText(name));
		setError({
			message: saved
				? `Ya existe «${saved.name}». Revisa la división guardada antes de crear otra.`
				: `«${name}» no aparece en la lista actualizada. Puedes volver a guardar.`,
		});
	}

	const retry = error?.retry;
	const onCheck = retry ? () => startTransition(() => checkList(retry)) : undefined;

	function save(input?: SplitPresetInput) {
		const action = editor?.deleting ? "delete" : current ? "update" : "create";
		// A different name can create a second division after an unanswered save.
		// Check the original name first and let the person decide after seeing the result.
		if (action === "create" && retry?.attemptedName && retry.attemptedName !== input?.name) {
			onCheck?.();
			return;
		}
		setError(null);
		startTransition(async () => {
			const result = await apiRequest("/api/admin/split-presets", {
				method: "POST",
				body: JSON.stringify({ action, id: current?.id, version: current?.version, input }),
			});
			if (result.err) {
				const { code, httpStatus, message } = result.val;
				const uncertain =
					action === "create" && (code === "NETWORK_ERROR" || (httpStatus ?? 0) >= 500);
				if (uncertain)
					await checkList({
						message:
							"No pudimos confirmar si se guardó. Revisa la lista antes de cambiar el nombre.",
						attemptedName: input?.name,
					});
				else if (httpStatus === 409) await checkList({ message });
				else setError({ message });
				return;
			}
			setStatus(action === "delete" ? "División eliminada." : "División guardada.");
			dirty.current = false;
			setEditor(null);
			router.refresh();
		});
	}

	return (
		<section className="mt-7 min-w-0 [overflow-wrap:anywhere]">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<Button onClick={() => show({})} disabled={pending}>
					<Plus size={18} aria-hidden />
					Nueva división
				</Button>
				<p
					className="text-positive-strong text-sm outline-none"
					ref={statusRef}
					role="status"
					tabIndex={-1}
				>
					{status}
				</p>
			</div>
			{!catalog.presets.length ? (
				<p className="border-line text-ink-muted mt-6 border-t pt-6 text-sm leading-6 text-pretty">
					Aún no hay divisiones. Guarda un grupo para repartir gastos en partes iguales, por
					porcentaje, por peso relativo o con montos fijos.
				</p>
			) : null}
			<ul className="divide-line border-line mt-6 divide-y border-y empty:hidden">
				{catalog.presets.map((preset) => {
					const { defaults } = preset;
					const missing = unavailableMembers(preset, catalog.people, names);
					const suggestions = [
						defaults.ruleKey && presetRuleLabel(catalog.rules, defaults.ruleKey),
						defaults.merchantName,
						kinds.find((k) => k.id === defaults.kindId)?.name,
						defaults.household && "toda la casa",
					].filter(Boolean);
					return (
						<li key={preset.id} className="flex flex-wrap items-center justify-between gap-3 py-5">
							<div className="min-w-0 flex-1 basis-56 [overflow-wrap:anywhere]">
								<h2 className="font-semibold">{preset.name}</h2>
								<p className="text-ink-muted mt-1 text-sm">
									{splitMethods[preset.method]} ·{" "}
									{preset.members
										.map((m) => names.get(m.participantId) ?? "Persona no encontrada")
										.join(", ")}
								</p>
								{suggestions.length ? (
									<p className="text-positive-strong mt-1 text-sm">
										Sugerida para {suggestions.join(" · ")}
									</p>
								) : null}
								{missing.length ? (
									<p className="text-danger mt-1 text-sm">
										Revisa las personas sin acceso ({missing.join(", ")}).
									</p>
								) : null}
							</div>
							<div className="flex flex-wrap gap-1">
								<Button
									aria-label={`Editar ${preset.name}`}
									variant="secondary"
									onClick={() => show({ preset })}
								>
									Editar
								</Button>
								<Button
									aria-label={`Eliminar ${preset.name}`}
									variant="ghost"
									className="text-danger"
									onClick={() => show({ preset, deleting: true })}
								>
									Eliminar
								</Button>
							</div>
						</li>
					);
				})}
			</ul>
			<Dialog
				open={open}
				onClose={dismiss}
				title={
					editor?.deleting
						? "Eliminar división"
						: editor?.preset
							? "Editar división"
							: "Nueva división"
				}
			>
				<div ref={content}>
					{editor?.deleting ? (
						<div className="grid gap-5 text-sm">
							<p className="leading-5 text-pretty [overflow-wrap:anywhere]">
								Se eliminará «{current?.name}» y sus sugerencias. Los gastos anteriores conservarán
								sus montos.
							</p>
							{error ? (
								<p
									className="text-danger leading-5 outline-none"
									ref={deleteAlert}
									role="alert"
									tabIndex={-1}
								>
									{error.message}
								</p>
							) : null}
							<div className="flex flex-wrap justify-end gap-2">
								{onCheck ? (
									<Button variant="secondary" disabled={pending} onClick={onCheck}>
										{pending ? "Revisando…" : "Revisar lista"}
									</Button>
								) : null}
								<Button variant="secondary" disabled={pending} onClick={() => show(null)}>
									Cancelar
								</Button>
								<Button variant="danger" disabled={pending} onClick={() => save()}>
									{pending && !onCheck
										? checking
											? "Revisando…"
											: "Eliminando…"
										: "Eliminar división"}
								</Button>
							</div>
						</div>
					) : (
						<PresetEditor
							catalog={catalog}
							checking={checking}
							confirming={confirming}
							dirtyRef={dirty}
							error={error}
							kinds={kinds}
							onCheck={onCheck}
							onDiscard={() => show(null)}
							onResume={() => setConfirming(false)}
							onSave={save}
							pending={pending}
							preset={editor?.preset}
						/>
					)}
				</div>
			</Dialog>
		</section>
	);
}
