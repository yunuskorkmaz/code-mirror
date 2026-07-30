package dev.codemirror.app;

import android.os.Handler;
import android.os.Looper;

import androidx.annotation.NonNull;

import com.termux.terminal.TerminalSession;

import org.json.JSONObject;

import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;

/**
 * The daemon's WebSocket, as a {@link TerminalSession.Transport}.
 *
 * The protocol has exactly two kinds of frame and the split is the whole design:
 * <b>binary frames are raw pty bytes</b> in both directions, and <b>text frames
 * are JSON control messages</b>. Nothing is parsed out of the byte stream and
 * nothing is encoded into it.
 *
 * The first thing a joining client receives is not a byte replay but a snapshot:
 * one ANSI blob that reconstructs the exact screen, produced by serializing the
 * daemon's own headless terminal. It arrives as ordinary binary data, so there
 * is nothing to do about it here — the emulator replays it and lands on the
 * current screen.
 */
public final class MirrorSocket extends WebSocketListener implements TerminalSession.Transport {

    public interface Events {
        /** The daemon accepted us; `cols`/`rows` are the session's real grid. */
        void onHello(String sessionName, int cols, int rows);

        /** The session's grid changed — because of us, or because of another client. */
        void onResized(int cols, int rows);

        /** How many clients are watching this session, including this one. */
        void onPeers(int count);

        /** Something the daemon refused: read-only, or a lock someone else holds. */
        void onRefused(String reason);

        /**
         * What the session is doing, derived from the agent's transcript and from
         * hooks — never scraped from the byte stream, whose layout changes
         * between releases.
         *
         * `inferred` marks idleness guessed from silence rather than observed
         * through a hook, and `unavailable` says the transcript never turned up.
         * Both have to survive into the UI: presenting a heuristic as a fact is
         * the failure mode the event layer exists to avoid.
         */
        void onState(String status, String message, boolean inferred, String unavailable);

        /** Whether this session is allowed to notify. Any client can change it. */
        void onMuted(boolean muted);

        /**
         * One entry of the conversation, mapped from the agent's transcript.
         *
         * `replace` is the batch that arrives with `hello` — the recent history —
         * as opposed to a single event arriving live.
         */
        void onEvents(java.util.List<ChatEvent> events, boolean replace);

        void onClosed(String reason);
    }

    private final Handler main = new Handler(Looper.getMainLooper());
    private final Daemon daemon;
    private final Events events;
    private WebSocket socket;
    private TerminalSession session;

    /**
     * Geometry reported before the socket opened.
     *
     * The view measures itself before the connection is up, and that first
     * measurement is the one that matters: it is what the session will wear
     * under the `latest` policy. Holding it and sending it on open is what stops
     * a phone from being handed a desktop-shaped terminal.
     */
    private int pendingCols;
    private int pendingRows;

    public MirrorSocket(Daemon daemon, Events events) {
        this.daemon = daemon;
        this.events = events;
    }

    public void connect(String sessionId, int cols, int rows, TerminalSession session) {
        this.session = session;
        Request request = new Request.Builder().url(daemon.attachUrl(sessionId, cols, rows)).build();
        socket = daemon.http().newWebSocket(request, this);
    }

    // ---------------------------------------------------------- Transport

    @Override
    public void write(byte[] data, int offset, int count) {
        WebSocket ws = socket;
        if (ws == null) return;
        ws.send(ByteString.of(data, offset, count));
    }

    @Override
    public void resize(int columns, int rows) {
        WebSocket ws = socket;
        if (ws == null) {
            pendingCols = columns;
            pendingRows = rows;
            return;
        }
        // "This is the grid I want when I am the one being used." The daemon
        // decides what to do with it; the answer comes back as `resized`.
        send("{\"t\":\"resize\",\"cols\":" + columns + ",\"rows\":" + rows + "}");
    }

    @Override
    public void close() {
        WebSocket ws = socket;
        socket = null;
        if (ws != null) ws.close(1000, "detached");
    }

    /**
     * Stop this session buzzing phones, or let it again.
     *
     * Per session rather than per device: what gets tiresome is one session
     * asking constantly, not notifications as an idea. Muting leaves the
     * activity feed alone — the session is still observed, it just stops being a
     * reason to pick the phone up.
     */
    public void setMuted(boolean muted) {
        send("{\"t\":\"mute\",\"muted\":" + muted + "}");
    }

    /** Ask the daemon to reshape the session and hold it there. */
    public void setSize(int columns, int rows) {
        send("{\"t\":\"setsize\",\"cols\":" + columns + ",\"rows\":" + rows + "}");
    }

    /** Ask for the current screen again, when a repaint is the only way out. */
    public void refresh() {
        send("{\"t\":\"refresh\"}");
    }

    /**
     * Change how the daemon decides the session's size.
     *
     * `latest` is "wear the shape of whoever is using me", which is what makes
     * picking up the phone make the session phone-shaped. Naming a geometry with
     * {@link #setSize} pins it instead, because holding a size someone typed and
     * following whoever types are contradictory instructions.
     */
    public void setPolicy(String policy) {
        send("{\"t\":\"policy\",\"sizePolicy\":\"" + policy + "\"}");
    }

    private void send(String json) {
        WebSocket ws = socket;
        if (ws != null) ws.send(json);
    }

    // ---------------------------------------------------- WebSocketListener

    @Override
    public void onOpen(@NonNull WebSocket webSocket, @NonNull Response response) {
        if (pendingCols > 0 && pendingRows > 0) resize(pendingCols, pendingRows);
    }

    @Override
    public void onMessage(@NonNull WebSocket webSocket, @NonNull ByteString bytes) {
        // Raw pty output. Handed straight to the emulator, which is on the main
        // thread — the session's queue does the hand-off.
        byte[] array = bytes.toByteArray();
        if (session != null) session.onRemoteData(array, array.length);
    }

    @Override
    public void onMessage(@NonNull WebSocket webSocket, @NonNull String text) {
        final JSONObject msg;
        try {
            msg = new JSONObject(text);
        } catch (Exception e) {
            return;
        }
        final String type = msg.optString("t");
        main.post(() -> {
            switch (type) {
                case "hello": {
                    JSONObject s = msg.optJSONObject("session");
                    if (s == null) return;
                    events.onHello(s.optString("name"), s.optInt("cols"), s.optInt("rows"));
                    events.onMuted(s.optBoolean("muted"));
                    // A session with no adapter has nothing being observed, and
                    // reporting an inferred state for a plain shell would be
                    // inventing information — except when a hook has already
                    // spoken. A hook is an observation, and it arrives for
                    // agents this daemon never spawned.
                    JSONObject state = s.optJSONObject("state");
                    boolean observed = !s.isNull("adapter")
                            || (state != null && "hook".equals(state.optString("source")));
                    if (observed) publishState(state);
                    else events.onState(null, null, false, null);
                    // `hello` carries the recent history, so the conversation is
                    // there to read the moment a session opens rather than
                    // filling up from whatever happens next.
                    events.onEvents(ChatEvent.parseAll(msg.optJSONArray("events")), true);
                    break;
                }
                case "event": {
                    publishState(msg.optJSONObject("state"));
                    ChatEvent event = ChatEvent.parse(msg.optJSONObject("event"));
                    if (event != null) {
                        events.onEvents(java.util.Collections.singletonList(event), false);
                    }
                    break;
                }
                case "resized":
                    events.onResized(msg.optInt("cols"), msg.optInt("rows"));
                    break;
                case "peers":
                    events.onPeers(msg.optInt("n"));
                    break;
                case "muted":
                    events.onMuted(msg.optBoolean("muted"));
                    break;
                case "refused":
                    events.onRefused(msg.optString("reason"));
                    break;
                case "exit":
                    if (session != null) session.onRemoteExit(msg.optInt("code"));
                    break;
                default:
                    // `writer`, `policy` — nothing to do with them yet.
                    break;
            }
        });
    }

    private void publishState(JSONObject state) {
        if (state == null) return;
        events.onState(
                state.optString("status", null),
                state.optString("message", null),
                state.optBoolean("inferred"),
                state.isNull("unavailable") ? null : state.optString("unavailable"));
    }

    @Override
    public void onFailure(@NonNull WebSocket webSocket, @NonNull Throwable t, Response response) {
        final String reason = t.getMessage() == null ? "connection lost" : t.getMessage();
        main.post(() -> events.onClosed(reason));
    }

    @Override
    public void onClosed(@NonNull WebSocket webSocket, int code, @NonNull String reason) {
        main.post(() -> events.onClosed(reason.isEmpty() ? "disconnected" : reason));
    }
}
