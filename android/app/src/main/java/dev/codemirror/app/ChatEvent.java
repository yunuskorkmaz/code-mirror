package dev.codemirror.app;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * One entry of the conversation.
 *
 * These come from the daemon's event layer, which maps them out of Claude Code's
 * JSONL transcript — never out of the byte stream. That is the whole reason a
 * chat view is possible at all: the rendered TUI is a picture of a conversation,
 * the transcript is the conversation.
 *
 * A plain shell produces none of these, which is why the chat view is offered
 * only for a session that has an adapter.
 */
public final class ChatEvent {

    public final String kind;
    public final long at;
    public final String text;
    public final String tool;
    public final String detail;
    public final boolean ok;
    public final String denial;
    /** Hook events carry the name of the hook rather than a body. */
    public final String name;

    private ChatEvent(JSONObject json) {
        kind = json.optString("kind", "");
        at = json.optLong("at", 0L);
        text = json.isNull("text") ? null : json.optString("text", null);
        tool = json.isNull("tool") ? null : json.optString("tool", null);
        detail = json.isNull("detail") ? null : json.optString("detail", null);
        ok = json.optBoolean("ok", true);
        denial = json.isNull("denial") ? null : json.optString("denial", null);
        name = json.isNull("name") ? null : json.optString("name", null);
    }

    public static ChatEvent parse(JSONObject json) {
        return json == null ? null : new ChatEvent(json);
    }

    public static List<ChatEvent> parseAll(JSONArray array) {
        List<ChatEvent> out = new ArrayList<>();
        if (array == null) return out;
        for (int i = 0; i < array.length(); i++) {
            ChatEvent event = parse(array.optJSONObject(i));
            if (event != null) out.add(event);
        }
        return out;
    }

    /** What the user typed, as opposed to what the agent did. */
    public boolean isPrompt() {
        return "prompt".equals(kind);
    }

    public boolean isMessage() {
        return "message".equals(kind);
    }

    /**
     * Tool activity and hooks are the running commentary between messages —
     * shown, but not as something anyone said.
     */
    public boolean isNote() {
        return !isPrompt() && !isMessage();
    }

    /** One line for a note; the bubbles use {@link #text} directly. */
    public String summary() {
        switch (kind) {
            case "tool-start":
                return detail == null || detail.isEmpty() ? tool : tool + "  " + detail;
            case "tool-done":
                return ok ? "done" : "failed";
            case "tool-denied":
                return "denied" + (denial == null ? "" : "  " + denial);
            case "hook":
                // The two hooks that exist say "waiting for you" and "turn over";
                // the raw names are Claude Code's, not something to show.
                if ("Notification".equals(name)) return text == null ? "waiting for you" : text;
                return "turn finished";
            default:
                return kind;
        }
    }
}
