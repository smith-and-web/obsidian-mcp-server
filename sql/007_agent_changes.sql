-- Agent writes and scoped keys (server >= 1.19.0). Idempotent; safe on every start.

-- The change ledger also journals MCP writes made with a scoped agent key. Maintenance rows keep
-- actor NULL; agent rows carry the key's name, the block id their text carries (^id), the exact
-- text they inserted (block undo removes only that), and an optional caller request id.
-- A create records before_sha '' (the note did not exist) and before_text ''.
ALTER TABLE brain_changes ADD COLUMN IF NOT EXISTS actor text;
ALTER TABLE brain_changes ADD COLUMN IF NOT EXISTS block_id text;
ALTER TABLE brain_changes ADD COLUMN IF NOT EXISTS request_id text;
ALTER TABLE brain_changes ADD COLUMN IF NOT EXISTS inserted_text text;
CREATE INDEX IF NOT EXISTS brain_changes_actor_at ON brain_changes (collection, actor, at);

-- Learning signals carry who made them: the scoped key's name, or 'full' for the main key.
-- Rows from a key with learn=false are still logged (they score recall) but heat, trails,
-- co-read, the click rerank and the learn report leave them out.
ALTER TABLE IF EXISTS mcp_sessions ADD COLUMN IF NOT EXISTS actor text;
ALTER TABLE IF EXISTS mcp_sessions ADD COLUMN IF NOT EXISTS learn boolean NOT NULL DEFAULT true;
ALTER TABLE IF EXISTS search_log ADD COLUMN IF NOT EXISTS actor text;
ALTER TABLE IF EXISTS search_log ADD COLUMN IF NOT EXISTS learn boolean NOT NULL DEFAULT true;
ALTER TABLE IF EXISTS note_reads ADD COLUMN IF NOT EXISTS actor text;
ALTER TABLE IF EXISTS note_reads ADD COLUMN IF NOT EXISTS learn boolean NOT NULL DEFAULT true;
