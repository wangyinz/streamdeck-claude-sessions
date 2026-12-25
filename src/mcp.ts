import { RolloutQuestions } from "./questions";

// Full rollouts and the WSL helper's redacted markers use the same lifecycle.
export type McpWait = "prompt" | "slow" | "background";
// Latency is a diagnostic only. It never authorizes treating the turn as blocked.
const SLOW_MS = 8_000;
const EXPIRY_MS = 10 * 60_000;

type Payload = {
	type?: string; role?: string; phase?: string;
	name?: string; namespace?: string; input?: string; mcp?: boolean;
	call_id?: string; id?: string | number; server_name?: string;
	item?: { type?: string; id?: string };
};

function isMcpCall(p: Payload): boolean {
	if (p.mcp === true) return true; // WSL marker, classified before crossing the distro boundary
	if ([p.namespace, p.name].some(v => typeof v === "string" && /^mcp__[^\s]+/.test(v))) return true;
	if (p.name !== "exec" || typeof p.input !== "string") return false;
	// Match calls in code-mode envelopes, never execute, log or retain their inputs.
	return /\btools\s*(?:\.\s*mcp__[\w.-]+|\[\s*["']mcp__[\w.-]+["']\s*\])\s*\(/.test(p.input)
		|| (/\beval\s*\(\s*load\s*\(/.test(p.input) && /\bawait\s+sky\.get_app_state\s*\(\s*\{/.test(p.input));
}

export function isMcpItem(item: Payload["item"]) {
	return /^(?:mcp_tool_call|mcpToolCall|McpToolCall)$/.test(item?.type ?? "");
}

/** Pair outstanding calls and explicit prompts separately, scoped to one task and turn. */
export function mcpWait(records: unknown[], started = 0, now = Date.now()): McpWait | undefined {
	const calls = new Map<string, number>();
	const questions = new RolloutQuestions();
	const prompts = new Map<string, string | undefined>();
	for (const value of records) {
		const record = value as { timestamp?: string; type?: string; payload?: Payload } | null;
		const p = record?.payload;
		if (record?.type === "compacted" || (record?.type === "event_msg" &&
			(p?.type === "context_compacted" || (p?.type === "item_completed" && p.item?.type === "ContextCompaction")))) {
			questions.compacted();
			continue;
		}
		if (!p || typeof p.type !== "string") continue;
		const event = record?.type === "event_msg";
		const response = record?.type === "response_item";
		if (!event && !response) continue;

		if ((event && /^(?:task|turn)_(?:started|complete|completed|aborted|failed|interrupted)$/.test(p.type))
			|| (response && p.type === "message" && p.phase === "final_answer")) {
			questions.clear();
			calls.clear();
			prompts.clear();
			continue;
		}
		const at = Date.parse(record?.timestamp ?? "");
		const valid = at >= started && at <= now;
		const id = event && isMcpItem(p.item) ? p.item?.id : p.call_id;
		if (response) questions.observe(p, id, valid ? at : undefined);
		if (event && p.type.startsWith("elicitation_") && p.id != null) {
			const key = JSON.stringify([p.server_name, p.id]);
			if (p.type === "elicitation_request" && valid && now - at < 6 * 3_600_000) {
				prompts.set(key, id ?? (calls.size === 1 ? [...calls.keys()][0] : undefined));
			} else if (["elicitation_response", "elicitation_resolved", "elicitation_cancelled"].includes(p.type)) {
				const call = prompts.get(key);
				if (call) calls.delete(call);
				prompts.delete(key);
			}
			continue;
		}
		if (typeof id !== "string" || !id) continue;
		const closed = event ? p.type === "mcp_tool_call_end" || (p.type === "item_completed" && isMcpItem(p.item))
			: ["custom_tool_call_output", "function_call_output", "mcp_tool_call_output"].includes(p.type);
		if (closed) {
			calls.delete(id);
			for (const [key, owner] of prompts) if (owner === id) prompts.delete(key);
			continue;
		}
		if (!valid) continue;
		// "completed" on a function call may just mean the arguments finished streaming.
		const opened = event ? p.type === "mcp_tool_call_begin" || (p.type === "item_started" && isMcpItem(p.item))
			: p.type === "mcp_tool_call" || (["function_call", "custom_tool_call"].includes(p.type) && isMcpCall(p));
		if (opened || (event && p.type === "mcp_tool_call_progress" && calls.has(id))) calls.set(id, at);
	}
	const question = questions.state(now);
	if (question === "prompt" || prompts.size) return "prompt";
	if (question === "background") return question;
	for (const at of calls.values()) {
		if (now - at >= SLOW_MS && now - at < EXPIRY_MS) return "slow";
	}
}
