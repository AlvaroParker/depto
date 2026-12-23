export interface SettlementObligation {
	householdId: string;
	shareId: string;
	expenseId: string;
	expenseVersion: number;
	debtorId: string;
	creditorId: string;
	remainingMinor: number;
}

/** The same amount applies to every share in order, once per share. */
export interface SettlementPath {
	amountMinor: number;
	shareIds: string[];
	/** Additional agreement for simplification only. Empty for a direct payment. */
	requiredAgreementParticipantIds: string[];
}

export interface SuggestedTransfer {
	debtorId: string;
	creditorId: string;
	amountMinor: number;
	paths: SettlementPath[];
}

export interface SettlementPlan {
	obligations: SettlementObligation[];
	transfers: SuggestedTransfer[];
	/** Closed paths with no cash transfer, including reciprocal pairs. */
	offsets: SettlementPath[];
}

function snapshot(input: readonly SettlementObligation[]) {
	const seen = new Set<string>();
	const versions = new Map<string, number>();
	let total = 0;
	const obligations = input.map((row) => {
		const { householdId, shareId, expenseId, expenseVersion } = row;
		const { debtorId, creditorId, remainingMinor } = row;
		const ids = [householdId, shareId, expenseId, debtorId, creditorId];
		if (ids.some((id) => typeof id !== "string" || !id.trim()) || debtorId === creditorId) {
			throw new Error("Invalid settlement identity or direction.");
		}
		if (householdId !== input[0].householdId || seen.has(shareId)) {
			throw new Error("Settlement requires unique shares from one household.");
		}
		seen.add(shareId);
		if (
			!Number.isSafeInteger(expenseVersion) ||
			expenseVersion <= 0 ||
			(versions.has(expenseId) && versions.get(expenseId) !== expenseVersion)
		) {
			throw new Error("Invalid or inconsistent expense version.");
		}
		versions.set(expenseId, expenseVersion);
		// The gross sum bounds every intermediate balance and transfer, even before offsets.
		total += remainingMinor;
		if (
			!Number.isSafeInteger(remainingMinor) ||
			remainingMinor < 0 ||
			!Number.isSafeInteger(total)
		) {
			throw new RangeError("Invalid settlement amount or unsafe total.");
		}
		return {
			householdId,
			shareId,
			expenseId,
			expenseVersion,
			debtorId,
			creditorId,
			remainingMinor,
		};
	});
	return obligations.sort((a, b) => (a.shareId < b.shareId ? -1 : a.shareId > b.shareId ? 1 : 0));
}

// Parallel shares for a pair form a stack. Only the next outstanding share matters to a search.
type Graph = Map<string, Map<string, SettlementObligation[]>>;

function shortestPath(graph: Graph, starts: Iterable<string>, accepts: (id: string) => boolean) {
	const queue = [...starts];
	const via = new Map<string, SettlementObligation | null>();
	for (const start of queue) via.set(start, null);
	for (const id of queue) {
		for (const [next, shares] of graph.get(id) ?? []) {
			if (via.has(next)) continue;
			via.set(next, shares.at(-1)!);
			if (accepts(next)) {
				const path: SettlementObligation[] = [];
				for (let edge = via.get(next); edge; edge = via.get(edge.debtorId)) path.push(edge);
				return path.reverse();
			}
			queue.push(next);
		}
	}
	throw new Error("Cannot reconcile outstanding shares.");
}

function consume(graph: Graph, path: SettlementObligation[], limit: number): SettlementPath {
	const amountMinor = path.reduce((min, share) => Math.min(min, share.remainingMinor), limit);
	const participants = new Set<string>();
	for (const share of path) {
		participants.add(share.debtorId).add(share.creditorId);
		share.remainingMinor -= amountMinor;
		if (share.remainingMinor === 0) {
			const outgoing = graph.get(share.debtorId)!;
			const shares = outgoing.get(share.creditorId)!;
			shares.pop();
			if (!shares.length) outgoing.delete(share.creditorId);
		}
	}
	return {
		amountMinor,
		shareIds: path.map((share) => share.shareId),
		requiredAgreementParticipantIds: path.length === 1 ? [] : [...participants],
	};
}

/** Suggest transfers and offsets for one household without recording payments or consent. */
export function calculateSettlementPlan(input: readonly SettlementObligation[]): SettlementPlan {
	const obligations = snapshot(input);
	const pending = obligations.filter((s) => s.remainingMinor > 0).map((s) => ({ ...s }));
	const graph: Graph = new Map();
	const net = new Map<string, number>();
	for (const { debtorId, creditorId, remainingMinor } of pending) {
		net.set(debtorId, (net.get(debtorId) ?? 0) - remainingMinor);
		net.set(creditorId, (net.get(creditorId) ?? 0) + remainingMinor);
	}
	for (const [id, outgoing] of Map.groupBy(pending, (s) => s.debtorId)) {
		const byCreditor = Map.groupBy(outgoing, (s) => s.creditorId);
		for (const shares of byCreditor.values()) shares.reverse();
		graph.set(id, byCreditor);
	}

	// Search from all net debtors together so an indirect path never preempts a direct one.
	const debtors = new Set([...net.keys()].filter((id) => net.get(id)! < 0));
	const transfers = new Map<string, SuggestedTransfer>();
	while (debtors.size) {
		const path = shortestPath(graph, debtors, (id) => net.get(id)! > 0);
		const { debtorId } = path[0];
		const { creditorId } = path.at(-1)!;
		const owed = -net.get(debtorId)!;
		const due = net.get(creditorId)!;
		const part = consume(graph, path, Math.min(owed, due));
		net.set(debtorId, part.amountMinor - owed);
		net.set(creditorId, due - part.amountMinor);
		if (part.amountMinor === owed) debtors.delete(debtorId);

		// Direct debts can be paid together. A redirected chain needs its own
		// signatures and one exact transfer, even for the same two endpoints.
		const key = JSON.stringify([debtorId, creditorId, path.length > 1 ? part.shareIds : null]);
		const transfer = transfers.get(key) ?? { debtorId, creditorId, amountMinor: 0, paths: [] };
		transfer.amountMinor += part.amountMinor;
		transfer.paths.push(part);
		transfers.set(key, transfer);
	}

	// Every remaining vertex is balanced, so each remaining edge has a return path.
	const offsets: SettlementPath[] = [];
	for (const share of pending) {
		while (share.remainingMinor) {
			const back = shortestPath(graph, [share.creditorId], (id) => id === share.debtorId);
			offsets.push(consume(graph, [share, ...back], share.remainingMinor));
		}
	}
	return { obligations, transfers: [...transfers.values()], offsets };
}
