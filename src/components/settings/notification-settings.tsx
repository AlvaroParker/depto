"use client";

import { Building2, LoaderCircle, Mail, RefreshCw, Save, type LucideIcon } from "lucide-react";
import Link from "next/link";
import { type FormEvent, type ReactNode, useState, useTransition } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/field";
import type { ApiResult } from "@/lib/api/client";
import { saveNotificationDefaults, saveNotificationPreferences } from "@/lib/api/notifications";
import {
	FIRST_NOTIFICATION_HOUR,
	LAST_NOTIFICATION_HOUR,
	NOTIFICATION_KINDS,
	NOTIFICATION_LEAD_DAYS,
} from "@/lib/const/notifications";
import { santiagoDate } from "@/lib/types/household-bills";
import {
	STALE_NOTIFICATION_SETTINGS,
	type NotificationChoices,
	type NotificationSettingsView,
} from "@/lib/types/notifications";
import { formatExpenseDate } from "@/lib/util/format";

const HOURS = Array.from(
	{ length: LAST_NOTIFICATION_HOUR - FIRST_NOTIFICATION_HOUR + 1 },
	(_, index) => FIRST_NOTIFICATION_HOUR + index,
);

const DISABLED_SELECT =
	"disabled:border-line disabled:bg-paper-strong disabled:text-ink-muted disabled:opacity-100";

type Saved = ApiResult<{ settings: NotificationSettingsView }>;

function pickChoices({ hour, kinds, leadDays }: NotificationChoices): NotificationChoices {
	return { hour, kinds, leadDays };
}

function sameChoices(a: NotificationChoices, b: NotificationChoices) {
	return (
		a.hour === b.hour &&
		a.leadDays === b.leadDays &&
		NOTIFICATION_KINDS.every(({ key }) => a.kinds[key] === b.kinds[key])
	);
}

/** Used by each card, with its result in a reserved line. */
function useSave() {
	const [error, setError] = useState<{ message: string; stale: boolean } | null>(null);
	const [notice, setNotice] = useState("");
	const [pending, startTransition] = useTransition();
	return {
		clear() {
			setError(null);
			setNotice("");
		},
		error,
		fail(message: string) {
			setError({ message, stale: false });
			setNotice("");
		},
		notice,
		pending,
		/**
		 * `accept` keeps the answer only when it still shows what this card sent. Otherwise another tab
		 * saved right after, and taking its revision would let this card's older choices overwrite it.
		 */
		save(
			request: () => Promise<Saved>,
			accept: (settings: NotificationSettingsView) => boolean,
			message: string,
		) {
			setError(null);
			setNotice("");
			startTransition(async () => {
				const result = await request();
				if (result.err) {
					setError({ message: result.val.message, stale: result.val.code === "STALE_SETTINGS" });
				} else if (accept(result.val.settings)) {
					setNotice(message);
				} else {
					setError({ message: STALE_NOTIFICATION_SETTINGS, stale: true });
				}
			});
		},
	};
}

interface CardProps {
	children: ReactNode;
	description: string;
	icon: LucideIcon;
	id: string;
	/** True while either card is saving, so one tab sends one change at a time. */
	locked: boolean;
	onSubmit: () => void;
	saveLabel: string;
	state: ReturnType<typeof useSave>;
	title: string;
}

function NotificationCard({
	children,
	description,
	icon: Icon,
	id,
	locked,
	onSubmit,
	saveLabel,
	state,
	title,
}: CardProps) {
	const { error, notice, pending } = state;
	return (
		<section
			aria-labelledby={`${id}-title`}
			className="border-line bg-paper/85 shadow-card mt-8 max-w-full min-w-0 rounded-3xl border p-4 sm:p-7"
		>
			<div className="flex min-w-0 flex-wrap items-start gap-4">
				<span className="bg-accent/10 text-accent-strong grid size-11 shrink-0 place-items-center rounded-2xl">
					<Icon aria-hidden size={21} />
				</span>
				<div className="min-w-0 flex-1 basis-32">
					<h2
						className="font-display text-2xl font-semibold [overflow-wrap:anywhere]"
						id={`${id}-title`}
					>
						{title}
					</h2>
					<p className="text-ink-muted mt-1 text-sm leading-6 [overflow-wrap:anywhere]">
						{description}
					</p>
				</div>
			</div>
			<form
				// The scroll margin keeps a focused control clear of the fixed bars on small screens.
				className="mt-6 grid min-w-0 gap-6 [&_:is(input,select,button)]:scroll-my-28"
				onSubmit={(event: FormEvent<HTMLFormElement>) => {
					event.preventDefault();
					if (locked) return;
					if (error?.stale) window.location.reload();
					else onSubmit();
				}}
			>
				{children}
				<div className="flex flex-col gap-3 sm:min-h-11 sm:flex-row sm:items-center sm:justify-between">
					{/* Both regions stay mounted, so screen readers announce each new result. */}
					<div className="min-h-10 min-w-0 text-sm leading-5 sm:flex sm:min-h-11 sm:items-center">
						<p className="text-danger" role="alert">
							{error?.message}
						</p>
						<p className="text-positive-strong" role="status">
							{notice}
						</p>
					</div>
					{/* One button throughout: disabling or replacing it would drop keyboard focus. */}
					<Button
						aria-disabled={locked}
						className="w-full shrink-0 aria-disabled:cursor-not-allowed aria-disabled:opacity-55 sm:w-auto"
						type="submit"
						variant={error?.stale ? "secondary" : "primary"}
					>
						{pending ? (
							<LoaderCircle aria-hidden className="animate-spin" size={16} />
						) : error?.stale ? (
							<RefreshCw aria-hidden size={16} />
						) : (
							<Save aria-hidden size={16} />
						)}
						{pending ? "Guardando…" : error?.stale ? "Cargar versión actual" : saveLabel}
					</Button>
				</div>
			</form>
		</section>
	);
}

interface ChoiceFieldsProps {
	disabled: boolean;
	id: string;
	onChange: (choices: NotificationChoices) => void;
	value: NotificationChoices;
}

/** Always visible, so following the household shows exactly what will arrive and nothing moves. */
function ChoiceFields({ disabled, id, onChange, value }: ChoiceFieldsProps) {
	return (
		<>
			<fieldset className="min-w-0" disabled={disabled}>
				<legend className="text-sm font-semibold">Qué incluye el resumen</legend>
				<div className="mt-2 grid gap-x-5 sm:grid-cols-2">
					{NOTIFICATION_KINDS.map(({ description, key, label }) => (
						<label
							className="flex min-h-11 items-start gap-3 py-2.5 text-sm has-enabled:cursor-pointer"
							key={key}
						>
							<input
								aria-describedby={`${id}-${key}-description`}
								aria-labelledby={`${id}-${key}-label`}
								checked={value.kinds[key]}
								className="accent-accent mt-0.5 size-5 shrink-0"
								onChange={(event) =>
									onChange({ ...value, kinds: { ...value.kinds, [key]: event.target.checked } })
								}
								type="checkbox"
							/>
							<span className="min-w-0">
								<span className="block font-medium" id={`${id}-${key}-label`}>
									{label}
								</span>
								<span
									className="text-ink-muted mt-0.5 block text-xs leading-5"
									id={`${id}-${key}-description`}
								>
									{description}
								</span>
							</span>
						</label>
					))}
				</div>
			</fieldset>
			<div className="grid min-w-0 gap-5 sm:grid-cols-2 sm:items-start">
				<SelectField
					className={DISABLED_SELECT}
					disabled={disabled}
					hint="Hora de Santiago. Puede llegar un poco después."
					id={`${id}-hour`}
					label="Enviar desde las"
					onChange={(event) => onChange({ ...value, hour: Number(event.target.value) })}
					value={value.hour}
				>
					{HOURS.map((hour) => (
						<option key={hour} value={hour}>
							{String(hour).padStart(2, "0")}:00
						</option>
					))}
				</SelectField>
				<SelectField
					className={DISABLED_SELECT}
					disabled={disabled || !value.kinds.bill_due}
					hint="Cuánto antes de la fecha de pago avisamos."
					id={`${id}-lead`}
					label="Anticipación de los vencimientos"
					onChange={(event) => onChange({ ...value, leadDays: Number(event.target.value) })}
					value={value.leadDays}
				>
					{NOTIFICATION_LEAD_DAYS.map((days) => (
						<option key={days} value={days}>
							{days === 1 ? "1 día antes" : `${days} días antes`}
						</option>
					))}
				</SelectField>
			</div>
		</>
	);
}

function Destination({ email, emailVerified, lastSentAt }: NotificationSettingsView) {
	return (
		<div className="border-line grid min-w-0 gap-2 border-y py-4 text-sm">
			<div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
				<span className="min-w-0 [overflow-wrap:anywhere]">
					{email ? (
						<>
							Se envía a <strong className="font-semibold">{email}</strong>
						</>
					) : (
						"Tu cuenta no tiene un correo."
					)}
				</span>
				{email ? (
					<Badge tone={emailVerified ? "paid" : "pending"}>
						{emailVerified ? "Verificado" : "Sin verificar"}
					</Badge>
				) : null}
			</div>
			{emailVerified ? (
				<p className="text-ink-muted text-xs leading-5">
					{lastSentAt
						? `Último resumen: ${formatExpenseDate(santiagoDate(new Date(lastSentAt)))}.`
						: "Todavía no te hemos enviado ninguno."}
				</p>
			) : (
				<p className="text-ink-muted leading-6">
					Puedes guardar tus preferencias, pero no te enviaremos nada hasta que{" "}
					<Link
						className="text-accent-strong font-semibold underline underline-offset-4"
						href="/settings#correo"
					>
						{email ? "verifiques este correo" : "agregues y verifiques un correo"}
					</Link>
					.
				</p>
			)}
		</div>
	);
}

interface NotificationSettingsProps {
	canManage: boolean;
	householdName: string;
	initialSettings: NotificationSettingsView;
	mailAvailable: boolean;
}

export function NotificationSettings({
	canManage,
	householdName,
	initialSettings,
	mailAvailable,
}: NotificationSettingsProps) {
	// The address, the last summary and what the household uses now, from the latest answer.
	const [settings, setSettings] = useState(initialSettings);
	// Each card keeps the revision of the choices it shows until it saves them or the page reloads.
	// Saving one card never refreshes the other's revision, so its older choices still conflict.
	const [ownRevision, setOwnRevision] = useState(initialSettings.preferences.revision);
	const [defaultsRevision, setDefaultsRevision] = useState(initialSettings.defaults.revision);
	const [enabled, setEnabled] = useState(initialSettings.preferences.enabled);
	const [follows, setFollows] = useState(initialSettings.preferences.followsHousehold);
	const [own, setOwn] = useState(() => pickChoices(initialSettings.preferences));
	const [defaults, setDefaults] = useState(() => pickChoices(initialSettings.defaults));
	const personal = useSave();
	const household = useSave();
	const locked = personal.pending || household.pending;
	const choices = follows ? pickChoices(settings.defaults) : own;

	function savedOutcome() {
		if (!enabled) return "No recibirás avisos.";
		if (!settings.emailVerified) return "Empezaremos cuando verifiques tu correo.";
		if (!mailAvailable) return "Empezaremos cuando se active el envío de correos.";
		return "Recibirás las novedades desde ahora.";
	}

	function savePersonal() {
		if (enabled && !Object.values(choices.kinds).some(Boolean)) {
			personal.fail(
				follows
					? "La casa no tiene ningún tipo de aviso activo. Elige los tuyos."
					: "Elige al menos un tipo de aviso.",
			);
			return;
		}
		const sent = { ...choices, enabled, followsHousehold: follows, revision: ownRevision };
		personal.save(
			() => saveNotificationPreferences(sent),
			(saved) => {
				const { preferences } = saved;
				const same =
					preferences.enabled === sent.enabled &&
					preferences.followsHousehold === sent.followsHousehold &&
					(sent.followsHousehold || sameChoices(preferences, sent));
				if (!same) return false;
				setOwnRevision(preferences.revision);
				setSettings(saved);
				return true;
			},
			`Guardado. ${savedOutcome()}`,
		);
	}

	function saveDefaults() {
		const sent = { ...defaults, revision: defaultsRevision };
		household.save(
			() => saveNotificationDefaults(sent),
			(saved) => {
				if (!sameChoices(saved.defaults, sent)) return false;
				setDefaultsRevision(saved.defaults.revision);
				setSettings(saved);
				return true;
			},
			"Preferencias de la casa guardadas.",
		);
	}

	return (
		<>
			{mailAvailable ? null : (
				<p className="border-pending/20 bg-pending/10 text-ink mt-6 rounded-2xl border px-4 py-3 text-sm leading-6">
					El envío de correos no está disponible por ahora. Puedes guardar tus preferencias y se
					aplicarán cuando se active.
				</p>
			)}
			<NotificationCard
				description={`Un correo con las novedades de ${householdName} que te corresponden. Como máximo uno al día, y ninguno si no hay novedades.`}
				icon={Mail}
				id="own-notifications"
				locked={locked}
				onSubmit={savePersonal}
				saveLabel="Guardar mis avisos"
				state={personal}
				title="Tu resumen"
			>
				<Destination {...settings} />
				<label className="flex min-h-11 cursor-pointer items-center gap-3 text-base font-semibold">
					<input
						checked={enabled}
						className="accent-accent size-5 shrink-0"
						disabled={personal.pending}
						onChange={(event) => {
							setEnabled(event.target.checked);
							personal.clear();
						}}
						type="checkbox"
					/>
					Recibir el resumen por correo
				</label>
				<fieldset className="min-w-0" disabled={!enabled || personal.pending}>
					<legend className="text-sm font-semibold">Preferencias</legend>
					<div className="mt-3 grid gap-x-5 gap-y-3 sm:grid-cols-2">
						{[
							{ label: "Usar las de la casa", value: true },
							{ label: "Elegir las mías", value: false },
						].map(({ label, value }) => (
							<label
								className="border-line has-checked:border-accent has-checked:bg-accent/5 flex min-h-11 items-center gap-3 rounded-xl border px-4 py-3 text-sm has-enabled:cursor-pointer"
								key={label}
							>
								<input
									checked={follows === value}
									className="accent-accent size-4 shrink-0"
									name="notification-source"
									onChange={() => {
										// Start from what the household uses instead of an unrelated earlier draft.
										if (!value) setOwn(pickChoices(settings.defaults));
										setFollows(value);
										personal.clear();
									}}
									type="radio"
								/>
								{label}
							</label>
						))}
					</div>
				</fieldset>
				<ChoiceFields
					disabled={!enabled || follows || personal.pending}
					id="own-notifications"
					onChange={(next) => {
						setOwn(next);
						personal.clear();
					}}
					value={choices}
				/>
				<p className="text-ink-muted text-xs leading-5">
					El correo no incluye enlaces de pago, números de cliente ni datos bancarios. Los detalles
					se ven en la app.
				</p>
			</NotificationCard>
			{canManage ? (
				<NotificationCard
					description="Se aplican a quienes usan las preferencias de la casa. No activan el correo de nadie: cada persona decide si quiere recibirlo."
					icon={Building2}
					id="household-notifications"
					locked={locked}
					onSubmit={saveDefaults}
					saveLabel="Guardar para la casa"
					state={household}
					title="Preferencias de la casa"
				>
					<ChoiceFields
						disabled={household.pending}
						id="household-notifications"
						onChange={(next) => {
							setDefaults(next);
							household.clear();
						}}
						value={defaults}
					/>
				</NotificationCard>
			) : null}
		</>
	);
}
