-- The one standalone agents route that may authorize, whatever file is restored (docs/trd/agents.md).
CREATE TABLE agent_route (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  route_id TEXT NOT NULL
) STRICT;
