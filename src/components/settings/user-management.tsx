"use client";

import {
	Landmark,
	LogOut,
	Mail,
	Pencil,
	Save,
	ShieldCheck,
	Trash2,
	UserCog,
	UserPlus,
	UserRound,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useMemo, useState, useTransition } from "react";
import type { FormEvent } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, SelectField } from "@/components/ui/field";
import { ParticipantBankAccountDialog } from "@/components/settings/participant-bank-account-dialog";
import { createUser, deleteUser, updateUser, updateUserRole } from "@/lib/api/users";
import { HOUSEHOLD_ROLE_LABELS, type HouseholdRole } from "@/lib/const/roles";
import type { ManagedUser } from "@/lib/types/user";
import type { ParticipantBankAccount } from "@/lib/types/bank-account";

interface UserManagementProps {
	currentUserId: string;
	householdName: string;
	initialUsers: ManagedUser[];
}

const roleOrder: Record<HouseholdRole, number> = { admin: 0, member: 1 };

function sortUsers(users: ManagedUser[]): ManagedUser[] {
	return [...users].sort(
		(first, second) =>
			roleOrder[first.role] - roleOrder[second.role] ||
			first.displayName.localeCompare(second.displayName, "es-CL"),
	);
}

export function UserManagement({
	currentUserId,
	householdName,
	initialUsers,
}: UserManagementProps) {
	const router = useRouter();
	const [users, setUsers] = useState(initialUsers);
	const [createRole, setCreateRole] = useState<HouseholdRole>("member");
	const [removingUser, setRemovingUser] = useState<ManagedUser | null>(null);
	const [editingUser, setEditingUser] = useState<ManagedUser | null>(null);
	const [roleUser, setRoleUser] = useState<ManagedUser | null>(null);
	const [bankUser, setBankUser] = useState<ManagedUser | null>(null);
	const [formError, setFormError] = useState("");
	const [fieldErrors, setFieldErrors] = useState<Record<string, string[] | undefined>>({});
	const [dialogError, setDialogError] = useState("");
	const [editFieldErrors, setEditFieldErrors] = useState<Record<string, string[] | undefined>>({});
	const [notice, setNotice] = useState("");
	const [pending, startTransition] = useTransition();
	const counts = useMemo(
		() => ({
			admins: users.filter((user) => user.role === "admin").length,
			members: users.filter((user) => user.role === "member").length,
		}),
		[users],
	);

	function submit(formData: FormData) {
		setFormError("");
		setFieldErrors({});
		setNotice("");
		startTransition(async () => {
			const result = await createUser({
				displayName: String(formData.get("displayName") ?? ""),
				email: String(formData.get("email") ?? ""),
				password: String(formData.get("password") ?? ""),
				role: createRole,
				username: String(formData.get("username") ?? ""),
			});
			if (result.err) {
				setFormError(result.val.message);
				setFieldErrors(result.val.errors ?? {});
				return;
			}
			setUsers((current) => sortUsers([...current, result.val.user]));
			setNotice(`Acceso creado para ${result.val.user.displayName}.`);
			const form = document.getElementById("create-user-form");
			if (form instanceof HTMLFormElement) form.reset();
			setCreateRole("member");
		});
	}

	function submitCreateForm(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		submit(new FormData(event.currentTarget));
	}

	function closeDialogs() {
		if (pending) return;
		setRemovingUser(null);
		setEditingUser(null);
		setRoleUser(null);
		setDialogError("");
		setEditFieldErrors({});
	}

	function confirmRemoval() {
		if (!removingUser) return;
		const target = removingUser;
		const leaving = target.id === currentUserId;
		setDialogError("");
		setNotice("");
		startTransition(async () => {
			const result = await deleteUser(target.id);
			if (result.err) {
				setDialogError(result.val.message);
				return;
			}
			setRemovingUser(null);
			if (leaving) {
				router.replace("/households");
				router.refresh();
				return;
			}
			setUsers((current) => current.filter((user) => user.id !== target.id));
			setNotice(`${target.displayName} ya no tiene acceso a esta casa.`);
		});
	}

	function submitRole(formData: FormData) {
		if (!roleUser) return;
		const target = roleUser;
		const role: HouseholdRole = formData.get("role") === "admin" ? "admin" : "member";
		setDialogError("");
		setNotice("");
		startTransition(async () => {
			const result = await updateUserRole(target.id, role);
			if (result.err) {
				setDialogError(result.val.message);
				return;
			}
			setRoleUser(null);
			if (target.id === currentUserId && role !== "admin") {
				router.replace("/settings");
				router.refresh();
				return;
			}
			setUsers((current) =>
				sortUsers(current.map((user) => (user.id === target.id ? { ...user, role } : user))),
			);
			setNotice(`${target.displayName} ahora es ${HOUSEHOLD_ROLE_LABELS[role].toLowerCase()}.`);
		});
	}

	function submitEdit(formData: FormData) {
		if (!editingUser) return;
		setDialogError("");
		setEditFieldErrors({});
		setNotice("");
		const password = String(formData.get("password") ?? "");
		startTransition(async () => {
			const result = await updateUser(editingUser.id, {
				displayName: String(formData.get("displayName") ?? ""),
				email: String(formData.get("email") ?? ""),
				...(password ? { password } : {}),
				username: String(formData.get("username") ?? editingUser.username),
			});
			if (result.err) {
				setDialogError(result.val.message);
				setEditFieldErrors(result.val.errors ?? {});
				return;
			}
			setUsers((current) =>
				sortUsers(current.map((user) => (user.id === result.val.user.id ? result.val.user : user))),
			);
			setNotice(`El acceso de ${result.val.user.displayName} fue actualizado.`);
			setEditingUser(null);
		});
	}

	function saveBankAccount(bankAccount: ParticipantBankAccount) {
		if (!bankUser) return;
		setUsers((current) =>
			current.map((user) => (user.id === bankUser.id ? { ...user, bankAccount } : user)),
		);
		setNotice(`Datos bancarios de ${bankUser.displayName} actualizados.`);
		setBankUser(null);
	}

	function removeBankAccount() {
		if (!bankUser) return;
		setUsers((current) =>
			current.map((user) => (user.id === bankUser.id ? { ...user, bankAccount: null } : user)),
		);
		setNotice(`Datos bancarios de ${bankUser.displayName} eliminados.`);
		setBankUser(null);
	}

	const dialogErrorMessage = dialogError ? (
		<p
			className="border-danger/20 bg-danger/8 text-danger rounded-xl border px-4 py-3 text-sm"
			role="alert"
		>
			{dialogError}
		</p>
	) : null;
	const removingSelf = removingUser?.id === currentUserId;
	const editingSelf = editingUser?.id === currentUserId;

	return (
		<div className="mt-8 grid min-w-0 grid-cols-[minmax(0,1fr)] gap-6 xl:grid-cols-[minmax(20rem,0.72fr)_minmax(0,1.28fr)]">
			<section className="border-line bg-paper/85 shadow-card max-w-full min-w-0 rounded-3xl border p-4 sm:p-7">
				<div className="flex min-w-0 flex-wrap items-start gap-4">
					<span className="bg-accent/10 text-accent-strong grid size-11 shrink-0 place-items-center rounded-2xl">
						<UserPlus aria-hidden size={21} />
					</span>
					<div className="min-w-0 flex-1 basis-32">
						<h2 className="font-display text-2xl font-semibold [overflow-wrap:anywhere]">
							Nuevo acceso
						</h2>
						<p className="text-ink-muted mt-1 text-sm leading-6 [overflow-wrap:anywhere]">
							Crea una cuenta nueva que solo tendrá acceso a {householdName}. Si la persona ya tiene
							cuenta, invítala con un enlace.
						</p>
					</div>
				</div>
				<form className="mt-7 grid min-w-0 gap-5" id="create-user-form" onSubmit={submitCreateForm}>
					<Field
						error={fieldErrors.displayName?.[0]}
						id="displayName"
						label="Nombre"
						name="displayName"
						required
					/>
					<Field
						autoCapitalize="none"
						autoComplete="off"
						error={fieldErrors.username?.[0]}
						id="username"
						label="Usuario"
						name="username"
						required
					/>
					<SelectField
						error={fieldErrors.role?.[0]}
						id="role"
						label="Rol en la casa"
						name="role"
						onChange={(event) => setCreateRole(event.target.value === "admin" ? "admin" : "member")}
						required
						value={createRole}
					>
						<option value="member">{HOUSEHOLD_ROLE_LABELS.member}</option>
						<option value="admin">{HOUSEHOLD_ROLE_LABELS.admin}</option>
					</SelectField>
					<Field
						autoCapitalize="none"
						autoComplete="email"
						error={fieldErrors.email?.[0]}
						id="email"
						label="Correo"
						name="email"
						required
						type="email"
					/>
					<Field
						autoComplete="new-password"
						error={fieldErrors.password?.[0]}
						hint="Mínimo 12 caracteres."
						id="password"
						label="Contraseña inicial"
						minLength={12}
						name="password"
						required
						type="password"
					/>
					<Button className="w-full" disabled={pending} type="submit">
						<UserPlus aria-hidden size={18} /> {pending ? "Creando acceso…" : "Crear acceso"}
					</Button>
				</form>
			</section>

			<section className="min-w-0">
				<div className="border-line bg-paper-strong/55 mb-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border px-5 py-4">
					<div>
						<p className="font-display text-xl font-semibold">Accesos activos</p>
						<p className="text-ink-muted mt-0.5 text-xs">
							{counts.admins} con administración · {counts.members} miembros
						</p>
					</div>
					<Badge>{users.length} en total</Badge>
				</div>
				{formError ? (
					<p
						className="border-danger/20 bg-danger/8 text-danger mb-4 rounded-xl border px-4 py-3 text-sm"
						role="alert"
					>
						{formError}
					</p>
				) : null}
				{notice ? (
					<p
						className="border-positive/20 bg-positive/8 text-positive-strong mb-4 rounded-xl border px-4 py-3 text-sm"
						role="status"
					>
						{notice}
					</p>
				) : null}
				<div className="grid min-w-0 gap-3">
					{users.map((user) => {
						const isCurrent = user.id === currentUserId;
						const isAdmin = user.role === "admin";
						return (
							<article
								className="border-line bg-paper/90 grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-3 rounded-2xl border p-4 sm:flex sm:gap-4 sm:p-5"
								key={user.id}
							>
								<span
									className={
										isAdmin
											? "bg-positive/12 text-positive-strong grid size-11 shrink-0 place-items-center rounded-full"
											: "bg-ink/7 text-ink-muted grid size-11 shrink-0 place-items-center rounded-full"
									}
								>
									{isAdmin ? (
										<ShieldCheck aria-hidden size={20} />
									) : (
										<UserRound aria-hidden size={20} />
									)}
								</span>
								<div className="min-w-0 flex-1 overflow-hidden">
									<div className="flex flex-wrap items-center gap-2">
										<h3 className="truncate text-sm font-semibold sm:text-base">
											{user.displayName}
										</h3>
										<Badge
											className={
												isAdmin
													? "border-positive/20 bg-positive/10 text-positive-strong"
													: undefined
											}
										>
											{HOUSEHOLD_ROLE_LABELS[user.role]}
										</Badge>
										{isCurrent ? <span className="text-ink-faint text-xs">Tú</span> : null}
									</div>
									<p className="text-ink-muted mt-1 truncate text-xs">@{user.username}</p>
									<p className="text-ink-muted mt-1 flex items-center gap-1.5 truncate text-xs">
										<Mail aria-hidden size={13} /> {user.email ?? "Correo pendiente"}
									</p>
									<p className="text-ink-muted mt-1 flex items-center gap-1.5 truncate text-xs">
										<Landmark aria-hidden size={13} />{" "}
										{user.bankAccount
											? `${user.bankAccount.bankName} · ${user.bankAccount.accountType}`
											: "Datos bancarios pendientes"}
									</p>
								</div>
								<div className="border-line col-span-2 flex w-full shrink-0 flex-wrap items-center justify-end gap-1 border-t pt-2 sm:w-auto sm:border-0 sm:pt-0">
									<Button
										aria-label={`Administrar datos bancarios de ${user.displayName}`}
										className="size-11 shrink-0 p-0"
										disabled={pending}
										onClick={() => {
											setNotice("");
											setBankUser(user);
										}}
										variant="ghost"
									>
										<Landmark aria-hidden size={17} />
									</Button>
									<Button
										aria-label={`Cambiar rol de ${user.displayName}`}
										className="size-11 shrink-0 p-0"
										disabled={pending}
										onClick={() => {
											setNotice("");
											setDialogError("");
											setRoleUser(user);
										}}
										variant="ghost"
									>
										<UserCog aria-hidden size={17} />
									</Button>
									{user.canEditAccount ? (
										<Button
											aria-label={`Editar a ${user.displayName}`}
											className="size-11 shrink-0 p-0"
											disabled={pending}
											onClick={() => {
												setNotice("");
												setDialogError("");
												setEditFieldErrors({});
												setEditingUser(user);
											}}
											variant="ghost"
										>
											<Pencil aria-hidden size={17} />
										</Button>
									) : null}
									<Button
										aria-label={
											isCurrent ? "Salir de esta casa" : `Quitar a ${user.displayName} de la casa`
										}
										className="size-11 shrink-0 p-0"
										disabled={pending}
										onClick={() => {
											setDialogError("");
											setRemovingUser(user);
										}}
										variant="ghost"
									>
										{isCurrent ? (
											<LogOut aria-hidden size={18} />
										) : (
											<Trash2 aria-hidden size={18} />
										)}
									</Button>
								</div>
							</article>
						);
					})}
				</div>
			</section>

			<Dialog
				description={
					removingUser
						? removingSelf
							? users.length === 1
								? `Eres la única persona en ${householdName}: al salir, la casa se cerrará y nadie podrá volver a abrirla. Sus gastos se conservan, pero dejarán de estar disponibles.`
								: `Dejarás de tener acceso a ${householdName}. Tus gastos y pagos históricos se conservarán.`
							: `@${removingUser.username} dejará de tener acceso a ${householdName} y no aparecerá en nuevos gastos. Su actividad histórica se conservará y sus otras casas no cambian.`
						: undefined
				}
				onClose={closeDialogs}
				open={Boolean(removingUser)}
				title={removingSelf ? "Salir de la casa" : "Quitar de la casa"}
			>
				<div className="grid gap-5">
					{dialogErrorMessage}
					<div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
						<Button disabled={pending} onClick={closeDialogs} variant="secondary">
							Cancelar
						</Button>
						<Button disabled={pending} onClick={confirmRemoval} variant="danger">
							{removingSelf ? <LogOut aria-hidden size={17} /> : <Trash2 aria-hidden size={17} />}
							{pending
								? removingSelf
									? "Saliendo…"
									: "Quitando acceso…"
								: removingSelf
									? "Salir de la casa"
									: "Quitar acceso"}
						</Button>
					</div>
				</div>
			</Dialog>

			<Dialog
				description={
					roleUser
						? "Quienes administran gestionan personas, invitaciones, roles, categorías y los datos de la casa. Ambos roles registran y pagan gastos."
						: undefined
				}
				onClose={closeDialogs}
				open={Boolean(roleUser)}
				title={roleUser ? `Rol de ${roleUser.displayName}` : "Cambiar rol"}
			>
				{roleUser ? (
					<form action={submitRole} className="grid gap-5">
						<fieldset className="grid gap-2">
							<legend className="sr-only">Rol en la casa</legend>
							{(["admin", "member"] as const).map((role) => (
								<label
									className="border-line has-[:checked]:border-accent has-[:checked]:bg-accent/5 flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border px-4 py-3 text-sm"
									key={role}
								>
									<input
										className="accent-accent size-4"
										defaultChecked={roleUser.role === role}
										name="role"
										type="radio"
										value={role}
									/>
									{HOUSEHOLD_ROLE_LABELS[role]}
								</label>
							))}
						</fieldset>
						{dialogErrorMessage}
						<div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
							<Button disabled={pending} onClick={closeDialogs} variant="secondary">
								Cancelar
							</Button>
							<Button disabled={pending} type="submit">
								<Save aria-hidden size={17} />
								{pending ? "Guardando rol…" : "Guardar rol"}
							</Button>
						</div>
					</form>
				) : null}
			</Dialog>

			<Dialog
				description={
					editingUser
						? editingSelf
							? "Actualiza tus datos y, si quieres, tu usuario y contraseña."
							: `Actualiza el nombre y el correo de @${editingUser.username}. Solo esa persona puede cambiar su usuario y contraseña.`
						: undefined
				}
				onClose={closeDialogs}
				open={Boolean(editingUser)}
				title="Editar acceso"
			>
				{editingUser ? (
					<form action={submitEdit} className="grid gap-5">
						<Field
							defaultValue={editingUser.displayName}
							error={editFieldErrors.displayName?.[0]}
							id="edit-displayName"
							label="Nombre visible"
							name="displayName"
							required
						/>
						{editingSelf ? (
							<Field
								autoCapitalize="none"
								autoComplete="off"
								defaultValue={editingUser.username}
								error={editFieldErrors.username?.[0]}
								id="edit-username"
								label="Usuario"
								name="username"
								required
							/>
						) : null}
						<Field
							autoCapitalize="none"
							autoComplete="email"
							defaultValue={editingUser.email ?? ""}
							error={editFieldErrors.email?.[0]}
							id="edit-email"
							label="Correo"
							name="email"
							required
							type="email"
						/>
						{editingSelf ? (
							<Field
								autoComplete="new-password"
								error={editFieldErrors.password?.[0]}
								hint="Déjala en blanco para conservar la contraseña actual."
								id="edit-password"
								label="Nueva contraseña"
								minLength={12}
								name="password"
								type="password"
							/>
						) : null}
						{dialogErrorMessage}
						<div className="flex flex-col-reverse gap-3 pt-1 sm:flex-row sm:justify-end">
							<Button disabled={pending} onClick={closeDialogs} variant="secondary">
								Cancelar
							</Button>
							<Button disabled={pending} type="submit">
								<Save aria-hidden size={17} />
								{pending ? "Guardando cambios del acceso…" : "Guardar cambios"}
							</Button>
						</div>
					</form>
				) : null}
			</Dialog>

			{bankUser ? (
				<ParticipantBankAccountDialog
					onClose={() => setBankUser(null)}
					onRemoved={removeBankAccount}
					onSaved={saveBankAccount}
					user={bankUser}
				/>
			) : null}
		</div>
	);
}
