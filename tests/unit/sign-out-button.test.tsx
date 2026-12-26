// @vitest-environment jsdom

import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ signOut: vi.fn() }));

vi.mock("next-auth/react", () => ({ signOut: mocks.signOut }));

import { SignOutButton } from "@/components/layout/sign-out-button";

describe("SignOutButton", () => {
	beforeEach(() => mocks.signOut.mockReset());
	afterEach(cleanup);

	it("enables the compact control only when it can sign out", async () => {
		const container = document.createElement("div");
		container.innerHTML = renderToString(<SignOutButton />);
		const button = within(container).getByRole("button", { name: "Cerrar sesión" });
		expect(button).toBeDisabled();

		document.body.appendChild(container);
		render(<SignOutButton />, { container, hydrate: true });
		expect(button).toBeEnabled();
		expect(button).toHaveClass("size-11", "p-0");
		expect(button).toHaveTextContent("");
		await userEvent.setup().click(button);
		expect(mocks.signOut).toHaveBeenCalledWith({ redirectTo: "/login" });
	});

	it("renders a full-width labeled variant and signs out to login", async () => {
		const user = userEvent.setup();
		render(<SignOutButton className="justify-start" showLabel />);
		const button = screen.getByRole("button", { name: "Cerrar sesión" });

		expect(button).toHaveClass("w-full", "justify-start");
		await user.click(button);
		expect(mocks.signOut).toHaveBeenCalledWith({ redirectTo: "/login" });
	});
});
