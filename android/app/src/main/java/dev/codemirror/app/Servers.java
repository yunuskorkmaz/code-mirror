package dev.codemirror.app;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * The daemons this phone knows about.
 *
 * A daemon serves every working directory on one machine, so "which machine" is
 * a real question the moment there is more than one — a desktop and a laptop, or
 * the same desktop reached over USB and over Wi-Fi, which are different
 * addresses for the same sessions. Remembering them is the difference between
 * that being a choice and being a typing exercise on a phone keyboard.
 *
 * Stored as JSON in SharedPreferences rather than a database: this is a handful
 * of rows that changes once a month.
 */
public final class Servers {

    public static final class Server {
        public String label;
        public String base;
        public String token;

        public Server(String label, String base, String token) {
            this.label = label;
            this.base = base;
            this.token = token == null ? "" : token;
        }

        /** What to call it when nobody named it: the host, which is the useful part. */
        public String displayName() {
            if (label != null && !label.isEmpty()) return label;
            String shown = base.replaceFirst("^https?://", "");
            return shown.isEmpty() ? base : shown;
        }

        public Daemon daemon() {
            return new Daemon(base, token);
        }
    }

    private static final String PREFS = "code-mirror";
    private static final String KEY_SERVERS = "servers";
    private static final String KEY_CURRENT = "current-server";
    /** Where the address used to live, before there could be more than one. */
    private static final String KEY_LEGACY_BASE = "daemon-base";
    private static final String KEY_LEGACY_TOKEN = "daemon-token";

    private final SharedPreferences prefs;
    private final List<Server> servers = new ArrayList<>();
    private int current;

    public Servers(Context context) {
        prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        load();
    }

    private void load() {
        servers.clear();
        String raw = prefs.getString(KEY_SERVERS, null);
        if (raw != null) {
            try {
                JSONArray array = new JSONArray(raw);
                for (int i = 0; i < array.length(); i++) {
                    JSONObject json = array.getJSONObject(i);
                    servers.add(new Server(json.optString("label"), json.optString("base"), json.optString("token")));
                }
            } catch (Exception ignored) {
                // A corrupt list is not worth crashing over; it is re-enterable.
            }
        }
        // Carry over the single address from before this existed, so upgrading
        // does not silently lose the one daemon already configured.
        if (servers.isEmpty()) {
            String legacy = prefs.getString(KEY_LEGACY_BASE, null);
            if (legacy != null && !legacy.isEmpty()) {
                servers.add(new Server("", legacy, prefs.getString(KEY_LEGACY_TOKEN, "")));
                save();
            }
        }
        current = Math.min(Math.max(prefs.getInt(KEY_CURRENT, 0), 0), Math.max(servers.size() - 1, 0));
    }

    public void save() {
        JSONArray array = new JSONArray();
        for (Server server : servers) {
            JSONObject json = new JSONObject();
            try {
                json.put("label", server.label);
                json.put("base", server.base);
                json.put("token", server.token);
            } catch (Exception ignored) {
                continue;
            }
            array.put(json);
        }
        prefs.edit().putString(KEY_SERVERS, array.toString()).putInt(KEY_CURRENT, current).apply();
    }

    public List<Server> all() {
        return servers;
    }

    public boolean isEmpty() {
        return servers.isEmpty();
    }

    public Server currentServer() {
        return servers.isEmpty() ? null : servers.get(Math.min(current, servers.size() - 1));
    }

    public int currentIndex() {
        return current;
    }

    public void select(int index) {
        if (index < 0 || index >= servers.size()) return;
        current = index;
        save();
    }

    public void add(Server server) {
        servers.add(server);
        current = servers.size() - 1;
        save();
    }

    public void replace(int index, Server server) {
        if (index < 0 || index >= servers.size()) return;
        servers.set(index, server);
        save();
    }

    public void remove(int index) {
        if (index < 0 || index >= servers.size()) return;
        servers.remove(index);
        if (current >= servers.size()) current = Math.max(servers.size() - 1, 0);
        save();
    }
}
