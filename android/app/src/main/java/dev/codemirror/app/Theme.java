package dev.codemirror.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.res.Configuration;

import androidx.appcompat.app.AppCompatDelegate;

import com.termux.terminal.TerminalColors;

import java.util.Properties;

/**
 * Light, dark, or whatever the phone is doing.
 *
 * The phone's own setting is the default because a terminal is read at whatever
 * hour the machine needs attention, and that is exactly when a phone has already
 * been told which it is. The override exists because a dark room and a bright
 * screen are a personal argument, not a measurable one — the same reason the
 * font size is a per-device setting rather than a computed one.
 *
 * The terminal is themed here too. Chrome and terminal must agree: a dark
 * terminal dropped into a light page reads as a hole in the page, not as a
 * terminal. `TerminalColors.COLOR_SCHEME` is static, so this sets the default
 * foreground and background for every session the process opens.
 */
public final class Theme {

    public static final int SYSTEM = 0;
    public static final int LIGHT = 1;
    public static final int DARK = 2;

    /** The terminal's own theme: follow the app, or pin it. */
    public static final int TERMINAL_FOLLOW = 0;
    public static final int TERMINAL_DARK = 1;
    public static final int TERMINAL_LIGHT = 2;

    private static final String PREFS = "code-mirror";
    private static final String KEY_MODE = "theme-mode";
    private static final String KEY_TERMINAL = "terminal-theme";

    private Theme() {
    }

    public static int mode(Context context) {
        return prefs(context).getInt(KEY_MODE, SYSTEM);
    }

    public static void setMode(Context context, int mode) {
        prefs(context).edit().putInt(KEY_MODE, mode).apply();
        apply(mode);
    }

    /** Called before the first Activity is created, and again when it changes. */
    public static void apply(int mode) {
        AppCompatDelegate.setDefaultNightMode(
                mode == LIGHT ? AppCompatDelegate.MODE_NIGHT_NO
                        : mode == DARK ? AppCompatDelegate.MODE_NIGHT_YES
                        : AppCompatDelegate.MODE_NIGHT_FOLLOW_SYSTEM);
    }

    public static String label(int mode) {
        return mode == LIGHT ? "light" : mode == DARK ? "dark" : "system";
    }

    public static boolean isDark(Context context) {
        int flags = context.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        return flags == Configuration.UI_MODE_NIGHT_YES;
    }

    public static int terminalMode(Context context) {
        // Dark by default even in a light app. Every TUI worth mirroring —
        // Claude Code, psmux, anything with a status line — is written for a
        // dark terminal: dim greys for secondary text, bright primaries for
        // emphasis. On white the greys disappear and the brights glare, and the
        // result is a screen that is technically legible and actually unreadable.
        return prefs(context).getInt(KEY_TERMINAL, TERMINAL_DARK);
    }

    public static void setTerminalMode(Context context, int mode) {
        prefs(context).edit().putInt(KEY_TERMINAL, mode).apply();
        applyTerminalColors(context);
    }

    public static String terminalLabel(int mode) {
        return mode == TERMINAL_DARK ? "dark" : mode == TERMINAL_LIGHT ? "light" : "follow app";
    }

    public static boolean terminalIsDark(Context context) {
        int mode = terminalMode(context);
        if (mode == TERMINAL_DARK) return true;
        if (mode == TERMINAL_LIGHT) return false;
        return isDark(context);
    }

    public static int terminalBackground(Context context) {
        return context.getColor(terminalIsDark(context) ? R.color.terminal_bg_dark : R.color.terminal_bg_light);
    }

    /**
     * Point the emulator's default colours at the terminal theme.
     *
     * Only foreground and background: the sixteen indexed colours are what
     * programs actually ask for by name, and rewriting those would mean deciding
     * that this app knows better than the program what red means.
     */
    public static void applyTerminalColors(Context context) {
        boolean dark = terminalIsDark(context);
        Properties props = new Properties();
        props.setProperty("background", hex(context, dark ? R.color.terminal_bg_dark : R.color.terminal_bg_light));
        props.setProperty("foreground", hex(context, dark ? R.color.terminal_fg_dark : R.color.terminal_fg_light));
        try {
            TerminalColors.COLOR_SCHEME.updateWith(props);
        } catch (IllegalArgumentException ignored) {
            // A malformed colour would mean a broken resource, not a broken
            // session; the built-in scheme is a perfectly good fallback.
        }
    }

    private static String hex(Context context, int colorRes) {
        return String.format("#%06X", 0xFFFFFF & context.getColor(colorRes));
    }

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }
}
