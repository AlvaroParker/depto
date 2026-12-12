"use client";

import { KeyRound } from "lucide-react";
import { signIn } from "next-auth/react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import type { SessionPolicy } from "@/lib/auth/session-policy";
import { formatCount } from "@/lib/util/format";

interface LoginFormProps {
	callbackUrl: string;
	sessionPolicy: SessionPolicy;
}

export function LoginForm({ callbackUrl, sessionPolicy }: LoginFormProps) {
	const router = useRouter();
	const [error, setError] = useState("");
	const [remember, setRemember] = useState(false);
	const [pending, startTransition] = useTransition();

	function submit(formData: FormData) {
		const rememberDevice = formData.get("remember") === "on";
		// React resets the form after each attempt. A failed one must not undo this choice unnoticed.
		setRemember(rememberDevice);
		setError("");
		startTransition(async () => {
			const result = await signIn("credentials", {
				password: formData.get("password"),
				redirect: false,
				remember: String(rememberDevice),
				username: formData.get("username"),
			}).catch(() => null);
			if (!result) {
				setError("No pudimos conectarnos. Revisa tu conexión e inténtalo de nuevo.");
				return;
			}
			if (!result.ok || result.error) {
				setError(
					"El usuario o la contraseña no son válidos. Revisa ambos datos e inténtalo nuevamente.",
				);
				return;
			}
			router.replace(callbackUrl);
			router.refresh();
		});
	}

	return (
		<form action={submit} className="grid gap-5">
			<Field autoComplete="username" id="username" label="Usuario" name="username" required />
			<Field
				autoComplete="current-password"
				id="password"
				label="Contraseña"
				minLength={8}
				name="password"
				required
				type="password"
			/>
			<label className="flex min-h-11 items-start gap-3 text-sm">
				<input
					aria-describedby="remember-hint"
					aria-labelledby="remember-label"
					className="accent-accent mt-0.5 size-5 shrink-0"
					defaultChecked={remember}
					name="remember"
					type="checkbox"
				/>
				<span>
					<span className="font-medium" id="remember-label">
						Recordar este dispositivo
					</span>
					<span className="text-ink-muted mt-1 block text-xs leading-5" id="remember-hint">
						Mantén la sesión por {formatCount(sessionPolicy.rememberedDays, "día", "días")} solo en
						tu equipo. Sin marcar, se cierra tras{" "}
						{formatCount(sessionPolicy.idleHours, "hora", "horas")} sin uso o al cumplir 24 horas.
					</span>
				</span>
			</label>
			{error ? (
				<p
					className="border-danger/20 bg-danger/8 text-danger rounded-xl border px-4 py-3 text-sm"
					role="alert"
				>
					{error}
				</p>
			) : null}
			<Button className="w-full" disabled={pending} type="submit">
				<KeyRound aria-hidden size={18} />
				{pending ? "Ingresando…" : "Ingresar"}
			</Button>
			<Link
				className="text-accent-strong focus-visible:outline-accent inline-flex min-h-11 items-center justify-center rounded-lg text-sm font-semibold underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2"
				href="/recover"
			>
				¿Olvidaste tu contraseña?
			</Link>
		</form>
	);
}
