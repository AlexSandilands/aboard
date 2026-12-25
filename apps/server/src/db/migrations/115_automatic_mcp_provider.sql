-- The provider for the user's own MCP servers, board-wide, is gone: a ticket system or an automation runs on the one that
-- has the server its tools name, unless it picked one itself (ADR 0022).
DELETE FROM settings WHERE key = 'mcpProvider';
