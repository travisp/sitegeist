import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type SessionData, SessionsStore } from "@earendil-works/pi-web-ui";

/**
 * Extended SessionsStore that migrates old tool result messages from output to content format.
 */
export class SitegeistSessionsStore extends SessionsStore {
	// super.loadSession() delegates to this.get(), so migrating in get() avoids running migration twice.
	override async get(id: string): Promise<SessionData | null> {
		const session = await super.get(id);
		if (session) {
			return this.migrateSession(session);
		}
		return session;
	}

	private migrateSession(session: SessionData): SessionData {
		return {
			...session,
			messages: this.migrateToolResultMessages(session.messages),
		};
	}

	private migrateToolResultMessages(messages: AgentMessage[]): AgentMessage[] {
		return messages.map((msg) => {
			if (msg.role === "toolResult" && "output" in msg && !msg.content) {
				const legacy = msg as Record<string, unknown>;
				const { output, ...rest } = legacy;
				const text = typeof output === "string" ? output : JSON.stringify(output ?? "");
				return {
					...rest,
					content: [{ type: "text", text }],
				} as AgentMessage;
			}
			return msg;
		});
	}
}
