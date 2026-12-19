// One read-only query for native Codex and WSL. Bind :targets to a JSON array of
// [task ID, thread or segment ID] pairs. Never return question text or answers.
export const PENDING_QUESTIONS = `
WITH targets AS (
	SELECT json_extract(value, '$[0]') AS task, json_extract(value, '$[1]') AS id
	FROM json_each(:targets)
), latest AS (
	SELECT targets.task, t.thread_id, t.turn_id, t.status,
		   row_number() OVER (PARTITION BY targets.task ORDER BY t.rollout_ordinal DESC) AS rank
	FROM targets JOIN thread_turns t ON t.thread_id = targets.id
	WHERE t.rollout_ordinal = (SELECT max(u.rollout_ordinal) FROM thread_turns u WHERE u.thread_id = t.thread_id)
), active AS (
	SELECT * FROM latest WHERE rank = 1 AND status IN ('inProgress', 'in_progress')
), questions AS (
	SELECT a.task, i.rollout_ordinal AS asked,
		   json_array('request_user_input_async', json_extract(i.item_json, '$.id'), q.key) AS question
	FROM active a JOIN thread_items i ON i.thread_id = a.thread_id AND i.turn_id = a.turn_id
	JOIN json_each(i.item_json, '$.questions') q
	WHERE i.item_type = 'agentMessage' AND json_valid(i.item_json)
	  AND json_type(i.item_json, '$.questions') = 'array'
), messages AS (
	SELECT a.task, i.rollout_ordinal AS replied, trim(json_extract(c.value, '$.text'), char(9,10,13,32)) AS text
	FROM active a JOIN thread_items i ON i.thread_id = a.thread_id AND i.turn_id = a.turn_id
	JOIN json_each(i.item_json, '$.content') c
	WHERE i.item_type = 'userMessage' AND json_valid(i.item_json) AND c.type = 'object'
), envelopes AS (
	SELECT task, replied, substr(text, length('<send_user_message_question_reply>') + 1,
		length(text) - length('<send_user_message_question_reply></send_user_message_question_reply>')) AS body
	FROM messages
	WHERE instr(text, '<send_user_message_question_reply>') = 1
	  AND substr(text, -length('</send_user_message_question_reply>')) = '</send_user_message_question_reply>'
), answers AS (
	SELECT task, replied, json_extract(r.value, '$.questionItemId') AS question
	FROM envelopes JOIN json_each(CASE WHEN json_valid(body) THEN body ELSE '[]' END) r
	WHERE r.type = 'object'
)
SELECT DISTINCT task FROM questions q
WHERE NOT EXISTS (
	SELECT 1 FROM answers r WHERE r.task = q.task AND r.replied > q.asked
		AND CASE WHEN json_valid(r.question) THEN json(r.question) END = q.question
)`;

type QuestionPayload = {
	type?: string; role?: string; name?: string; arguments?: string; output?: string;
	content?: { type?: string; text?: string }[];
	// Redacted WSL markers: local aliases only, never question/answer text.
	inputMode?: "sync" | "async"; questionCount?: number; rejected?: boolean; replies?: [string, number][];
};

function parse(text?: string) {
	try { return text ? JSON.parse(text) : undefined; } catch { return undefined; }
}

/** Short-tail fallback for synchronous input, older schemas and lagging projections. */
export class RolloutQuestions {
	private sync = new Set<string>();
	private asyncCalls = new Map<string, Set<number>>();

	get pending() { return this.sync.size > 0 || this.asyncCalls.size > 0; }

	clear() {
		this.sync.clear();
		this.asyncCalls.clear();
	}

	private answer(call: string, index: number) {
		const pending = this.asyncCalls.get(call);
		if (!pending) return;
		pending.delete(index);
		if (!pending.size) this.asyncCalls.delete(call);
	}

	observe(p: QuestionPayload, call: string | undefined, current: boolean) {
		if (p.type === "function_call" && current && call) {
			if (p.inputMode === "sync" || p.name === "request_user_input") this.sync.add(call);
			if (p.inputMode === "async" || p.name === "request_user_input_async") {
				const count = p.questionCount ?? parse(p.arguments)?.questions?.length;
				if (Number.isInteger(count) && count > 0 && count <= 128) {
					this.asyncCalls.set(call, new Set(Array.from({ length: count }, (_, i) => i)));
				}
			}
		} else if (p.type === "function_call_output" && call) {
			this.sync.delete(call);
			// accepted:true is a delivery receipt, not a user reply.
			if (this.asyncCalls.has(call) && (p.rejected || parse(p.output)?.accepted === false)) this.asyncCalls.delete(call);
		} else if (this.asyncCalls.size && p.type === "message" && p.role === "user") {
			if (Array.isArray(p.replies)) {
				for (const key of p.replies) if (Array.isArray(key)) this.answer(key[0], key[1]);
			}
			if (!Array.isArray(p.content)) return;
			for (const chunk of p.content) {
				if (chunk?.type !== "input_text" || typeof chunk.text !== "string") continue;
				const body = chunk.text.trim().match(/^<send_user_message_question_reply>([\s\S]+)<\/send_user_message_question_reply>$/);
				const replies = parse(body?.[1]);
				if (!Array.isArray(replies)) continue;
				for (const reply of replies) {
					const key = parse(reply?.questionItemId);
					if (Array.isArray(key) && key[0] === "request_user_input_async") this.answer(key[1], key[2]);
				}
			}
		}
	}
}
