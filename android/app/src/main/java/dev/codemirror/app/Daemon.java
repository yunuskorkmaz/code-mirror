package dev.codemirror.app;

import android.net.Uri;

import androidx.annotation.NonNull;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;

import okhttp3.Call;
import okhttp3.Callback;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;

/**
 * The daemon's HTTP side: which sessions exist, and killing one.
 *
 * The WebSocket is {@link MirrorSocket}; this is only the small REST surface
 * around it. A token, when the daemon has one, travels as a query parameter —
 * the same way the web client carries it, and for the same reason: an installed
 * client launches with no place to put a header.
 */
public final class Daemon {

    /** What the picker needs to know about a session. */
    public static final class SessionInfo {
        public final String id;
        public final String name;
        public final String command;
        public final String cwd;
        public final int cols;
        public final int rows;
        public final int clients;

        SessionInfo(JSONObject json) {
            id = json.optString("id");
            name = json.optString("name");
            command = json.optString("command");
            cwd = json.optString("cwd");
            cols = json.optInt("cols");
            rows = json.optInt("rows");
            clients = json.optInt("clients");
        }

        @NonNull
        @Override
        public String toString() {
            return name;
        }
    }

    public interface SessionsCallback {
        void onSessions(List<SessionInfo> sessions);

        void onError(String message);
    }

    /** Something this machine can run, named by the daemon because a phone cannot guess. */
    public static final class Runner {
        public final String id;
        public final String label;
        public final String command;
        public final List<String> args = new ArrayList<>();

        Runner(JSONObject json) {
            id = json.optString("id");
            label = json.optString("label");
            command = json.optString("command");
            JSONArray a = json.optJSONArray("args");
            if (a != null) for (int i = 0; i < a.length(); i++) args.add(a.optString(i));
        }
    }

    /** A psmux session already running here, offered as an attach target. */
    public static final class PsmuxSession {
        public final String name;
        public final boolean attached;

        PsmuxSession(JSONObject json) {
            name = json.optString("name");
            attached = json.optBoolean("attached");
        }
    }

    /**
     * What a "new session" form has to guess at otherwise.
     *
     * The browser has no idea what this machine's directories are called and
     * neither does a phone, so the daemon says: its own cwd, the directories
     * sessions already run in, the runners installed here, and the psmux
     * sessions waiting to be attached to.
     */
    public static final class Defaults {
        public String cwd = "";
        public final List<String> dirs = new ArrayList<>();
        public final List<Runner> runners = new ArrayList<>();
        public final List<PsmuxSession> psmuxSessions = new ArrayList<>();
    }

    public interface DefaultsCallback {
        void onDefaults(Defaults defaults);

        void onError(String message);
    }

    private final OkHttpClient http = new OkHttpClient.Builder()
            // A daemon on a phone's own network answers in milliseconds; a daemon
            // that is asleep should say so quickly rather than hang the picker.
            .connectTimeout(6, TimeUnit.SECONDS)
            .readTimeout(10, TimeUnit.SECONDS)
            // The socket must never be reaped for being quiet: an idle agent
            // session produces nothing for hours and is still very much alive.
            .pingInterval(20, TimeUnit.SECONDS)
            .build();

    private static final MediaType JSON = MediaType.get("application/json");

    private final String base;
    private final String token;

    public Daemon(String base, String token) {
        this.base = base.endsWith("/") ? base.substring(0, base.length() - 1) : base;
        this.token = token;
    }

    public String base() {
        return base;
    }

    public String token() {
        return token;
    }

    public OkHttpClient http() {
        return http;
    }

    /** `base` with `path` appended and the token attached, if there is one. */
    public String url(String path) {
        Uri.Builder builder = Uri.parse(base + path).buildUpon();
        if (token != null && !token.isEmpty()) builder.appendQueryParameter("token", token);
        return builder.build().toString();
    }

    public void listSessions(final SessionsCallback callback) {
        http.newCall(new Request.Builder().url(url("/api/sessions")).build()).enqueue(new Callback() {
            @Override
            public void onFailure(@NonNull Call call, @NonNull IOException e) {
                callback.onError(e.getMessage() == null ? "unreachable" : e.getMessage());
            }

            @Override
            public void onResponse(@NonNull Call call, @NonNull Response response) throws IOException {
                try (Response r = response) {
                    if (r.code() == 401) {
                        callback.onError("unauthorized — this daemon wants a token");
                        return;
                    }
                    if (!r.isSuccessful() || r.body() == null) {
                        callback.onError("daemon answered " + r.code());
                        return;
                    }
                    List<SessionInfo> out = new ArrayList<>();
                    JSONArray array = new JSONObject(r.body().string()).optJSONArray("sessions");
                    if (array != null) {
                        for (int i = 0; i < array.length(); i++) out.add(new SessionInfo(array.getJSONObject(i)));
                    }
                    callback.onSessions(out);
                } catch (Exception e) {
                    callback.onError("bad answer: " + e.getMessage());
                }
            }
        });
    }

    public void loadDefaults(final DefaultsCallback callback) {
        http.newCall(new Request.Builder().url(url("/api/defaults")).build()).enqueue(new Callback() {
            @Override
            public void onFailure(@NonNull Call call, @NonNull IOException e) {
                callback.onError(e.getMessage() == null ? "unreachable" : e.getMessage());
            }

            @Override
            public void onResponse(@NonNull Call call, @NonNull Response response) {
                try (Response r = response) {
                    if (!r.isSuccessful() || r.body() == null) {
                        callback.onError("daemon answered " + r.code());
                        return;
                    }
                    JSONObject json = new JSONObject(r.body().string());
                    Defaults defaults = new Defaults();
                    defaults.cwd = json.optString("cwd");
                    JSONArray dirs = json.optJSONArray("dirs");
                    if (dirs != null) for (int i = 0; i < dirs.length(); i++) defaults.dirs.add(dirs.optString(i));
                    JSONArray runners = json.optJSONArray("runners");
                    if (runners != null) {
                        for (int i = 0; i < runners.length(); i++) defaults.runners.add(new Runner(runners.getJSONObject(i)));
                    }
                    // Absent on an older daemon, and absent is "none" rather than
                    // an error — most machines have no psmux server running.
                    JSONArray psmux = json.optJSONArray("psmuxSessions");
                    if (psmux != null) {
                        for (int i = 0; i < psmux.length(); i++) {
                            defaults.psmuxSessions.add(new PsmuxSession(psmux.getJSONObject(i)));
                        }
                    }
                    callback.onDefaults(defaults);
                } catch (Exception e) {
                    callback.onError("bad answer: " + e.getMessage());
                }
            }
        });
    }

    /**
     * Start a session.
     *
     * `cols`/`rows` are the phone's grid, sent so the session is born the shape
     * of the screen that asked for it rather than 120×32 and an immediate
     * reflow. The command is sent as typed — the runner buttons fill it in, so
     * the ordinary case is a path the daemon itself resolved.
     */
    public void createSession(String cwd, String name, String command, List<String> args,
                              int cols, int rows, final SessionsCallback callback) {
        JSONObject body = new JSONObject();
        try {
            body.put("cwd", cwd);
            if (name != null && !name.isEmpty()) body.put("name", name);
            body.put("command", command);
            body.put("args", new JSONArray(args));
            body.put("cols", cols);
            body.put("rows", rows);
        } catch (Exception e) {
            callback.onError("could not build request: " + e.getMessage());
            return;
        }
        Request request = new Request.Builder()
                .url(url("/api/sessions"))
                .post(RequestBody.create(body.toString(), JSON))
                .build();
        http.newCall(request).enqueue(new Callback() {
            @Override
            public void onFailure(@NonNull Call call, @NonNull IOException e) {
                callback.onError(e.getMessage() == null ? "unreachable" : e.getMessage());
            }

            @Override
            public void onResponse(@NonNull Call call, @NonNull Response response) {
                try (Response r = response) {
                    if (!r.isSuccessful()) {
                        String message = "daemon answered " + r.code();
                        if (r.body() != null) {
                            String text = r.body().string();
                            try {
                                message = new JSONObject(text).optString("error", message);
                            } catch (Exception ignored) {
                                // Not JSON; the status code is the whole answer.
                            }
                        }
                        callback.onError(message);
                        return;
                    }
                } catch (Exception e) {
                    callback.onError(e.getMessage() == null ? "bad answer" : e.getMessage());
                    return;
                }
                listSessions(callback);
            }
        });
    }

    /**
     * End a session for real.
     *
     * Distinct from closing the socket, which only leaves it — the session
     * outlives every client by design. For a session that is itself a `psmux
     * attach`, this ends the mirror and the multiplexer session behind it keeps
     * running.
     */
    public void killSession(String id, final SessionsCallback callback) {
        Request request = new Request.Builder().url(url("/api/sessions/" + id)).delete().build();
        http.newCall(request).enqueue(new Callback() {
            @Override
            public void onFailure(@NonNull Call call, @NonNull IOException e) {
                callback.onError(e.getMessage() == null ? "unreachable" : e.getMessage());
            }

            @Override
            public void onResponse(@NonNull Call call, @NonNull Response response) {
                response.close();
                listSessions(callback);
            }
        });
    }

    /** ws:// or wss:// for the attach endpoint, matching the base URL's scheme. */
    public String attachUrl(String sessionId, int cols, int rows) {
        Uri parsed = Uri.parse(base);
        String scheme = "https".equals(parsed.getScheme()) ? "wss" : "ws";
        Uri.Builder builder = parsed.buildUpon().scheme(scheme).path("/attach")
                .appendQueryParameter("id", sessionId)
                .appendQueryParameter("label", "android")
                .appendQueryParameter("cols", String.valueOf(cols))
                .appendQueryParameter("rows", String.valueOf(rows));
        if (token != null && !token.isEmpty()) builder.appendQueryParameter("token", token);
        return builder.build().toString();
    }
}
