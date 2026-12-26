"use client";

import {
	Landmark,
	DoorOpen,
	Mail,
	Save,
	ShieldCheck,
	UserCog,
	UserMinus,
	UserRound,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState, useTransition } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { ParticipantBankAccountDialog } from "@/components/settings/participant-bank-account-dialog";
import { deleteUser, updateUserRole } from "@/lib/api/users";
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
	const [removingUser, setRemovingUser] = useState<ManagedUser | null>(null);
	const [roleUser, setRoleUser] = useState<ManagedUser | null>(null);
	const [bankUser, setBankUser] = useState<ManagedUser | null>(null);
	const [dialogError, setDialogError] = useState("");
	const [notice, setNotice] = useState("");
	const [pending, startTransition] = useTransition();
	const counts = useMemo(
		() => ({
			admins: users.filter((user) => user.role === "admin").length,
			members: users.filter((user) => user.role === "member").length,
		}),
		[users],
	);

	function closeDialogs() {
		if (pending) return;
		setRemovingUser(null);
		setRoleUser(null);
		setDialogError("");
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

	return (
		<div className="mt-8 min-w-0">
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
								className="border-line bg-paper/90 grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-3 rounded-2xl border p-4 sm:p-5 xl:flex xl:gap-4"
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
								<div className="border-line col-span-2 flex w-full shrink-0 flex-wrap items-center justify-between gap-1 border-t pt-2 sm:justify-end xl:w-auto xl:border-0 xl:pt-0">
									<Button
										aria-label={`Administrar datos bancarios de ${user.displayName}`}
										className="px-2 text-xs sm:px-3 sm:text-sm"
										disabled={pending}
										onClick={() => {
											setNotice("");
											setBankUser(user);
										}}
										variant="ghost"
									>
										<Landmark aria-hidden className="hidden sm:block" size={17} />
										Datos bancarios
									</Button>
									<Button
										aria-label={`Cambiar rol de ${user.displayName}`}
										className="px-2 text-xs sm:px-3 sm:text-sm"
										disabled={pending}
										onClick={() => {
											setNotice("");
											setDialogError("");
											setRoleUser(user);
										}}
										variant="ghost"
									>
										<UserCog aria-hidden className="hidden sm:block" size={17} />
										Cambiar rol
									</Button>
									<Button
										aria-label={
											isCurrent ? "Salir de esta casa" : `Quitar a ${user.displayName} de la casa`
										}
										className="px-2 text-xs sm:px-3 sm:text-sm"
										disabled={pending}
										onClick={() => {
											setDialogError("");
											setRemovingUser(user);
										}}
										variant="ghost"
									>
										{isCurrent ? (
											<>
												<DoorOpen aria-hidden className="hidden sm:block" size={18} />
												Salir de esta casa
											</>
										) : (
											<>
												<UserMinus aria-hidden className="hidden sm:block" size={18} />
												Quitar
											</>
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
							? `Dejarás de tener acceso a ${householdName}. Tus gastos y pagos históricos se conservarán. Si nadie más queda en la casa, se cerrará y nadie podrá volver a abrirla.`
							: `@${removingUser.username} dejará de tener acceso a ${householdName} y no aparecerá en nuevos gastos. Su actividad histórica se conservará y sus otras casas no cambian.`
						: undefined
				}
				onClose={closeDialogs}
				open={Boolean(removingUser)}
				title={removingSelf ? "Salir de la casa" : "Quitar de la casa"}
			>
				<div className="grid gap-5">
					<p className="text-sm">
						{removingSelf
							? "Podrás seguir pagando lo que te quede pendiente."
							: "Podrá seguir pagando lo que le quede pendiente."}{" "}
						Para repartir las últimas cuentas, indica {removingSelf ? "tu" : "su"} último día en{" "}
						<Link
							className="text-accent-strong decoration-line-strong hover:decoration-accent font-semibold underline underline-offset-4"
							href="/departures"
						>
							Salidas de la casa
						</Link>
						.
					</p>
					<p className="text-sm">
						Los acuerdos entre varias personas que todavía no se aplican quedarán sin efecto. No
						transfieran más dinero por ellos.
					</p>
					{dialogErrorMessage}
					<div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
						<Button disabled={pending} onClick={closeDialogs} variant="secondary">
							Cancelar
						</Button>
						<Button disabled={pending} onClick={confirmRemoval} variant="danger">
							{removingSelf ? (
								<DoorOpen aria-hidden size={17} />
							) : (
								<UserMinus aria-hidden size={17} />
							)}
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
