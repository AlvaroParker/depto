/** ?1 household, ?2 and ?3 participants. A review includes both directions, even without netting. */
export const HAS_FOREIGN_DEBT = `EXISTS (
	SELECT 1 FROM expense_shares s JOIN expenses e ON e.id = s.expense_id
	WHERE e.household_id = ?1 AND e.deleted_at IS NULL AND e.currency <> 'CLP'
	  AND s.remaining_minor > 0
	  AND ((s.participant_id = ?2 AND s.paid_to_participant_id = ?3)
	    OR (s.participant_id = ?3 AND s.paid_to_participant_id = ?2))
)`;
