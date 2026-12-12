-- Only current suggestions live here. Expense shares remain independent CLP snapshots.
CREATE TABLE split_presets (
    id TEXT PRIMARY KEY NOT NULL,
    household_id TEXT NOT NULL REFERENCES households(id),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    name_key TEXT NOT NULL,
    merchant_key TEXT,
    definition TEXT NOT NULL CHECK (json_valid(definition)),
    UNIQUE (household_id, name_key),
    UNIQUE (household_id, merchant_key)
);

CREATE UNIQUE INDEX split_presets_household ON split_presets(household_id)
    WHERE json_extract(definition, '$.defaults.household') = 1;

CREATE UNIQUE INDEX split_presets_category ON split_presets(household_id, json_extract(definition, '$.defaults.kindId'));

CREATE UNIQUE INDEX split_presets_rule ON split_presets(household_id, json_extract(definition, '$.defaults.ruleKey'));
