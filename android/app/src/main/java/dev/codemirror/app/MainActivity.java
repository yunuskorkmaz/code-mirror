package dev.codemirror.app;

import android.content.Context;
import android.graphics.Typeface;
import android.os.Bundle;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import androidx.annotation.NonNull;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.termux.terminal.TerminalSession;
import com.termux.terminal.TerminalSessionClient;
import com.termux.view.TerminalView;
import com.termux.view.TerminalViewClient;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * The client: a list of sessions, and a terminal.
 *
 * The shape is deliberately not the web client's. The same things happen —
 * attach, start, resize, end — but a phone is not a page: the list is a screen
 * you arrive at rather than a dropdown in a header, the occasional controls are
 * bottom sheets rather than a drawer, and the one action worth a thumb has a
 * button under the thumb.
 *
 * The terminal is Termux's emulator and view, which is what makes the keyboard
 * behave: {@link #shouldEnforceCharBasedInput()} leaves the IME no composition
 * mode, so keystrokes arrive as typed rather than being held back until a space.
 */
public class MainActivity extends AppCompatActivity
        implements TerminalViewClient, MirrorService.Listener {

    private static final int DEFAULT_TEXT_SIZE_SP = 12;
    private static final int MIN_TEXT_SIZE_SP = 6;
    private static final int MAX_TEXT_SIZE_SP = 30;
    private static final String PREFS = "code-mirror";
    private static final String KEY_TEXT_SIZE = "text-size-sp";

    /** A session running `psmux attach` is a client of something that outlives it. */
    private static final Pattern ATTACH_COMMAND =
            Pattern.compile("(?i).*[\\\\/]psmux(\\.exe)?\"?\\s+(a|at|attach|attach-session)\\b.*");

    private LinearLayout home;
    private View homeScroll;
    private View keybar;
    private View backButton;
    private View fab;
    private TextView titleView;
    private TextView subtitleView;
    private TextView activityView;
    private TerminalView terminalView;
    private View chatView;
    private LinearLayout chatList;
    private android.widget.ScrollView chatScroll;
    private EditText chatInput;
    private View viewToggle;
    /** Which of the two views of this session is on screen. */
    private boolean chatOpen;

    private Servers servers;
    private Daemon daemon;
    /**
     * The connection lives in {@link MirrorService}, not here.
     *
     * An Activity dies with the screen; the session must not. Everything below
     * reads through the service so that locking the phone and coming back shows
     * the current screen rather than a re-attach.
     */
    private MirrorService service;
    private boolean bound;
    private Daemon.SessionInfo pendingConnect;
    private final List<Daemon.SessionInfo> sessions = new ArrayList<>();

    /**
     * Sticky modifiers, in three states rather than two.
     *
     * One tap arms the modifier for the next key; a second locks it until tapped
     * off. Without the armed state a chord is impossible to type — `ctrl` would
     * stay on and psmux's detach, Ctrl+B then d, would send Ctrl+B followed by
     * Ctrl+D, which closes the shell instead of leaving it. Without the locked
     * state a run like Ctrl+C Ctrl+D means arming twice.
     */
    private static final int CTRL = 0;
    private static final int ALT = 1;
    private final boolean[] modOn = new boolean[2];
    private final boolean[] modLocked = new boolean[2];
    private final TextView[] modButtons = new TextView[2];

    private View extraKeys;
    private int textSizeSp = DEFAULT_TEXT_SIZE_SP;
    /** The tracking state SGR was last decided for; see ensureSgr(). */
    private boolean sgrSetForTracking;
    /** Force mouse reporting on for a program that never asked; see forceMouse(). */
    private boolean forceMouse;
    private boolean muted;
    /** Ask the daemon to wear this device's shape whenever we attach. */
    private boolean followThisDevice;
    private static final String KEY_FOLLOW_DEVICE = "follow-this-device";

    /**
     * Redraw once the layout has stopped moving.
     *
     * The keyboard opening, the extra keys unfolding, a rotation — each one
     * changes the grid, and the view reports the new one as it goes. What it
     * cannot do is repair what is already on screen: the emulator reflows the
     * old picture into the new width, and reflowed text is not the same text.
     * A snapshot fixes it, but asking for one per layout pass would mean a dozen
     * during a keyboard animation, so it waits for quiet first.
     */
    private final android.os.Handler settleHandler = new android.os.Handler(android.os.Looper.getMainLooper());
    private static final int SETTLE_MS = 250;
    private final Runnable settle = () -> {
        if (socket() != null && terminalOpen()) socket().refresh();
    };

    private static final String KEY_FORCE_MOUSE = "force-mouse";
    /**
     * Any-event tracking plus the SGR encoding.
     *
     * `?1003h` rather than `?1000h`: a wheel is not a button press, and the
     * narrower modes do not report it. `?1006h` because X10 cannot encode a
     * column past 223 and these grids are routinely wider.
     */
    private static final String MOUSE_ON = "\033[?1003h\033[?1006h";
    private static final String MOUSE_OFF = "\033[?1003l\033[?1002l\033[?1000l";
    private int peers;
    private String loadError;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // Before setContentView: the theme decides which palette inflates.
        Theme.apply(Theme.mode(this));
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);
        Theme.applyTerminalColors(this);
        applySystemBars();

        home = findViewById(R.id.home);
        homeScroll = findViewById(R.id.homeScroll);
        keybar = findViewById(R.id.keybar);
        backButton = findViewById(R.id.back);
        fab = findViewById(R.id.fab);
        titleView = findViewById(R.id.title);
        subtitleView = findViewById(R.id.subtitle);
        activityView = findViewById(R.id.activity);
        terminalView = findViewById(R.id.terminal);
        chatView = findViewById(R.id.chat);
        chatList = findViewById(R.id.chatList);
        chatScroll = findViewById(R.id.chatScroll);
        chatInput = findViewById(R.id.chatInput);
        viewToggle = findViewById(R.id.viewToggle);

        textSizeSp = prefs().getInt(KEY_TEXT_SIZE, DEFAULT_TEXT_SIZE_SP);
        forceMouse = prefs().getBoolean(KEY_FORCE_MOUSE, false);
        followThisDevice = prefs().getBoolean(KEY_FOLLOW_DEVICE, true);

        terminalView.setTerminalViewClient(this);
        terminalView.setIsTerminalViewKeyLoggingEnabled(BuildConfig.DEBUG);
        // The view's own background has to match the emulator's, or the margin
        // left over when the grid does not divide evenly into the screen shows
        // through in the other theme's colour.
        terminalView.setBackgroundColor(Theme.terminalBackground(this));
        // setTextSize before setTypeface: the first call constructs the renderer
        // and the second reads mTextSize off it.
        terminalView.setTextSize(spToPx(textSizeSp));
        terminalView.setTypeface(Typeface.MONOSPACE);

        // Every layout pass on the terminal — keyboard, key panel, rotation —
        // schedules the settle. Debounced, so an animation costs one redraw.
        terminalView.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or_, ob) -> {
            if (l != ol || t != ot || r != or_ || b != ob) scheduleSettle();
        });

        viewToggle.setOnClickListener(v -> setChatOpen(!chatOpen));
        findViewById(R.id.chatSend).setOnClickListener(v -> sendChatInput());
        findViewById(R.id.menu).setOnClickListener(v -> showMenu());
        backButton.setOnClickListener(v -> showHome());
        fab.setOnClickListener(v -> openNewSession());
        buildKeyBar();

        servers = new Servers(this);
        if (!servers.isEmpty()) useCurrentServer();
        showHome();
        if (servers.isEmpty()) editServer(-1);
    }

    // ------------------------------------------------------------- screens

    /**
     * The session list: where the app opens, and where it returns.
     *
     * The socket is dropped on the way out. Leaving is not terminating — the
     * session outlives every client — but holding a socket open to a terminal
     * nobody is looking at costs the daemon a client for nothing.
     */
    private void showHome() {
        // Leaving the terminal drops the connection. The session outlives every
        // client, but a service holding a socket to a screen nobody is looking
        // at is an ongoing notification about nothing.
        if (service != null) service.disconnect();
        openSession = null;
        peers = 0;

        homeScroll.setVisibility(View.VISIBLE);
        fab.setVisibility(daemon == null ? View.GONE : View.VISIBLE);
        terminalView.setVisibility(View.GONE);
        chatView.setVisibility(View.GONE);
        chatOpen = false;
        keybar.setVisibility(View.GONE);
        backButton.setVisibility(View.GONE);
        viewToggle.setVisibility(View.GONE);
        activityView.setVisibility(View.GONE);
        titleView.setText("code-mirror");
        setSubtitle(daemon == null ? "no server yet" : currentServerName());
        renderHome();
        if (daemon != null) loadSessions();
    }

    private void showTerminal() {
        homeScroll.setVisibility(View.GONE);
        fab.setVisibility(View.GONE);
        chatOpen = false;
        chatView.setVisibility(View.GONE);
        terminalView.setVisibility(View.VISIBLE);
        keybar.setVisibility(View.VISIBLE);
        backButton.setVisibility(View.VISIBLE);
        ((TextView) viewToggle).setText("chat");
        terminalView.requestFocus();
    }

    private void scheduleSettle() {
        settleHandler.removeCallbacks(settle);
        settleHandler.postDelayed(settle, SETTLE_MS);
    }


    // ------------------------------------------------------------------ chat

    /**
     * The conversation, as a second view of the same session.
     *
     * Not a replacement for the terminal, and it could not be one: a permission
     * prompt is a TUI menu, and answering it means sending a keystroke to the
     * program drawing it. What this is for is reading — an agent's answer is
     * prose, and prose in a 60-column grid on a phone is a chore. So both views
     * drive the same pty and you switch by what you are doing: reading, or
     * answering.
     *
     * There is nothing to show for a session with no adapter — a plain shell has
     * no conversation — so the toggle is hidden for those rather than offering
     * an empty screen.
     */
    private void setChatOpen(boolean open) {
        chatOpen = open;
        chatView.setVisibility(open ? View.VISIBLE : View.GONE);
        terminalView.setVisibility(open ? View.GONE : View.VISIBLE);
        // The key bar belongs to the terminal: chat has its own input row, and
        // esc/ctrl/arrows mean nothing to a text field.
        keybar.setVisibility(open ? View.GONE : View.VISIBLE);
        ((TextView) viewToggle).setText(open ? "term" : "chat");
        if (open) {
            renderChat();
            chatScroll.post(() -> chatScroll.fullScroll(View.FOCUS_DOWN));
        } else {
            terminalView.requestFocus();
        }
    }

    /**
     * Send what was typed in the chat box to the pty.
     *
     * With a newline, because that is what "send" means to a program waiting at
     * a prompt — and a number typed alone is how a permission menu is answered,
     * which is the commonest thing anyone does from a phone.
     */
    private void sendChatInput() {
        String text = chatInput.getText().toString();
        if (text.isEmpty() || session() == null) return;
        session().write(text + "\r");
        chatInput.setText("");
    }

    private void renderChat() {
        chatList.removeAllViews();
        java.util.List<ChatEvent> events = service == null
                ? java.util.Collections.emptyList() : service.events();
        if (events.isEmpty()) {
            TextView empty = new TextView(this);
            empty.setText("Nothing recorded yet.\n\n"
                    + "This reads the agent's transcript, so it fills up as the conversation does.");
            empty.setTextColor(getColor(R.color.dim));
            empty.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
            empty.setGravity(Gravity.CENTER);
            empty.setPadding(dp(24), dp(64), dp(24), dp(24));
            chatList.addView(empty);
            return;
        }
        for (ChatEvent event : events) chatList.addView(chatRow(event));
    }

    /** Append without rebuilding: a long conversation is hundreds of views. */
    private void appendChat(java.util.List<ChatEvent> incoming) {
        if (!chatOpen) return;
        if (chatList.getChildCount() == 1 && !(chatList.getChildAt(0) instanceof LinearLayout)) {
            chatList.removeAllViews();
        }
        for (ChatEvent event : incoming) chatList.addView(chatRow(event));
        chatScroll.post(() -> chatScroll.fullScroll(View.FOCUS_DOWN));
    }

    private View chatRow(ChatEvent event) {
        if (event.isNote()) {
            // Tool calls and hooks are the commentary between messages: shown,
            // but never as something anyone said.
            TextView note = new TextView(this);
            note.setText(event.summary());
            note.setTextColor(getColor("tool-denied".equals(event.kind) ? R.color.danger : R.color.dim));
            note.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
            note.setTypeface(Typeface.MONOSPACE);
            note.setPadding(dp(8), dp(3), dp(8), dp(3));
            LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            params.setMargins(0, 0, 0, dp(2));
            note.setLayoutParams(params);
            return note;
        }

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        boolean mine = event.isPrompt();
        row.setGravity(mine ? Gravity.END : Gravity.START);

        TextView bubble = new TextView(this);
        bubble.setText(event.text == null ? "" : event.text);
        bubble.setTextColor(getColor(mine ? R.color.accent_text : R.color.fg));
        bubble.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        bubble.setBackground(getDrawable(mine ? R.drawable.bg_bubble_user : R.drawable.bg_bubble_agent));
        bubble.setPadding(dp(14), dp(10), dp(14), dp(10));
        bubble.setLineSpacing(dp(2), 1f);
        // Selectable because the useful thing in an agent's answer is often a
        // path or a command, and retyping one on a phone is not realistic.
        bubble.setTextIsSelectable(true);
        LinearLayout.LayoutParams bubbleParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        bubbleParams.setMargins(mine ? dp(48) : 0, dp(4), mine ? 0 : dp(48), dp(4));
        row.addView(bubble, bubbleParams);

        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        row.setLayoutParams(params);
        return row;
    }

    @Override
    public void onEvents(java.util.List<ChatEvent> incoming, boolean replace) {
        if (replace) renderChat();
        else appendChat(incoming);
    }

    /** Whether a session is open at all — in either of its two views. */
    private boolean terminalOpen() {
        return terminalView.getVisibility() == View.VISIBLE || chatOpen;
    }

    /**
     * Tell the system which way round its own bars are.
     *
     * The status and navigation bars draw their icons in one of two fixed
     * colours, and the system has no way to know that this app just painted a
     * light background behind them: left alone, a light theme gets white icons
     * on white and the clock, battery and back arrow all disappear.
     */
    private void applySystemBars() {
        WindowInsetsControllerCompat bars =
                WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        boolean light = !Theme.isDark(this);
        bars.setAppearanceLightStatusBars(light);
        bars.setAppearanceLightNavigationBars(light);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (daemon != null && !terminalOpen()) loadSessions();
    }

    @Override
    protected void onStart() {
        super.onStart();
        bindService(new android.content.Intent(this, MirrorService.class), connection, BIND_AUTO_CREATE);
    }

    /**
     * Stop listening, but leave the session running.
     *
     * This is the difference the service exists to make: the Activity going away
     * — a locked screen, a rotation, another app — must not take the connection
     * with it.
     */
    @Override
    protected void onStop() {
        super.onStop();
        if (service != null) service.setListener(null);
        if (bound) {
            unbindService(connection);
            bound = false;
            service = null;
        }
    }

    /** Back leaves the terminal before it leaves the app. */
    @Override
    public void onBackPressed() {
        if (terminalOpen()) showHome();
        else super.onBackPressed();
    }


    // --------------------------------------------------------------- service

    private final android.content.ServiceConnection connection = new android.content.ServiceConnection() {
        @Override
        public void onServiceConnected(android.content.ComponentName name, android.os.IBinder binder) {
            service = ((MirrorService.LocalBinder) binder).service();
            service.setListener(MainActivity.this);
            bound = true;
            if (pendingConnect != null) {
                Daemon.SessionInfo info = pendingConnect;
                pendingConnect = null;
                connect(info);
            } else if (service.isAttached()) {
                // Coming back to a session the service kept alive: adopt its
                // emulator rather than reconnecting. The screen is already
                // current — that is the whole point of the service.
                openSession = service.info();
                muted = service.isMuted();
                titleView.setText(openSession.name);
                terminalView.attachSession(service.session());
                showTerminal();
            }
        }

        @Override
        public void onServiceDisconnected(android.content.ComponentName name) {
            service = null;
            bound = false;
        }
    };

    private TerminalSession session() {
        return service == null ? null : service.session();
    }

    private MirrorSocket socket() {
        return service == null ? null : service.socket();
    }

    private Daemon.SessionInfo openSession;

    private android.content.SharedPreferences prefs() {
        return getSharedPreferences(PREFS, MODE_PRIVATE);
    }

    private int spToPx(int sp) {
        return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, sp, getResources().getDisplayMetrics());
    }

    private int dp(int value) {
        return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, getResources().getDisplayMetrics());
    }

    /**
     * The second line of the header, which mostly should not be there.
     *
     * On the list screen it names the server. Over a terminal it is a row of
     * pixels taken from the thing being read, so it appears only when there is
     * something to say — attaching, disconnected, refused.
     */
    private void setSubtitle(String text) {
        if (text == null || text.isEmpty()) {
            subtitleView.setVisibility(View.GONE);
            return;
        }
        subtitleView.setText(text);
        subtitleView.setVisibility(View.VISIBLE);
    }

    private String currentServerName() {
        Servers.Server server = servers == null ? null : servers.currentServer();
        return server == null ? "" : server.displayName();
    }

    // ---------------------------------------------------------- home screen

    private void renderHome() {
        home.removeAllViews();

        if (daemon == null) {
            home.addView(emptyState("No server yet",
                    "code-mirror runs on your machine and this app watches it. Add its address to begin.",
                    "add server", () -> editServer(-1)));
            return;
        }

        if (loadError != null) {
            home.addView(emptyState("Cannot reach " + currentServerName(), loadError,
                    "try again", this::loadSessions));
            return;
        }

        if (sessions.isEmpty()) {
            // A daemon with nothing running is a normal way to arrive, so say
            // what to do rather than only that there is nothing to see.
            home.addView(emptyState("Nothing running",
                    "No sessions on " + currentServerName() + " yet. Start one and it appears here.",
                    null, null));
            return;
        }

        for (Daemon.SessionInfo info : sessions) home.addView(sessionCard(info));
    }

    /**
     * The empty and error states, which are most of what a new user sees.
     *
     * Centred and spacious on purpose: a one-line grey sentence at the top of an
     * otherwise blank screen reads as something failing to load.
     */
    private View emptyState(String title, String detail, String action, Runnable onAction) {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER_HORIZONTAL);
        box.setPadding(dp(16), dp(72), dp(16), dp(24));

        TextView head = new TextView(this);
        head.setText(title);
        head.setTextColor(getColor(R.color.fg));
        head.setTextSize(TypedValue.COMPLEX_UNIT_SP, 19);
        head.setTypeface(null, Typeface.BOLD);
        head.setGravity(Gravity.CENTER);
        box.addView(head);

        TextView body = new TextView(this);
        body.setText(detail);
        body.setTextColor(getColor(R.color.dim));
        body.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        body.setGravity(Gravity.CENTER);
        body.setLineSpacing(dp(4), 1f);
        LinearLayout.LayoutParams bodyParams = new LinearLayout.LayoutParams(
                dp(280), ViewGroup.LayoutParams.WRAP_CONTENT);
        bodyParams.setMargins(0, dp(10), 0, dp(20));
        box.addView(body, bodyParams);

        if (action != null) {
            TextView button = new TextView(this);
            button.setText(action);
            button.setTextColor(getColor(R.color.panel));
            button.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
            button.setTypeface(null, Typeface.BOLD);
            button.setBackground(getDrawable(R.drawable.bg_fab));
            button.setPadding(dp(28), dp(14), dp(28), dp(14));
            button.setClickable(true);
            button.setOnClickListener(v -> onAction.run());
            box.addView(button);
        }
        return box;
    }

    /**
     * A session, as a card.
     *
     * The command matters as much as the name — "work" says nothing about
     * whether it is an agent or a shell — and the size matters because it is the
     * first thing to look at when a session does not fit the phone.
     */
    private View sessionCard(Daemon.SessionInfo info) {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(getDrawable(R.drawable.bg_card));
        card.setPadding(dp(16), dp(14), dp(16), dp(14));
        card.setOnClickListener(v -> connect(info));

        LinearLayout top = new LinearLayout(this);
        top.setOrientation(LinearLayout.HORIZONTAL);
        top.setGravity(Gravity.CENTER_VERTICAL);

        TextView name = new TextView(this);
        name.setText(info.name);
        name.setTextColor(getColor(R.color.fg));
        name.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17);
        name.setTypeface(null, Typeface.BOLD);
        name.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        top.addView(name);

        // Someone else is already watching. Worth knowing before joining: psmux
        // and the `smallest` policy both shrink a session to fit every client.
        if (info.clients > 0) {
            TextView watchers = new TextView(this);
            watchers.setText("● " + info.clients);
            watchers.setTextColor(getColor(R.color.ok));
            watchers.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            watchers.setPadding(0, 0, dp(10), 0);
            top.addView(watchers);
        }

        TextView end = new TextView(this);
        end.setText("✕");
        end.setTextColor(getColor(R.color.dim));
        end.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        end.setBackground(getDrawable(R.drawable.bg_header_button));
        end.setGravity(Gravity.CENTER);
        end.setPadding(dp(10), dp(8), dp(10), dp(8));
        end.setClickable(true);
        end.setOnClickListener(v -> confirmKill(info));
        top.addView(end);
        card.addView(top);

        TextView command = new TextView(this);
        command.setText(info.command);
        command.setTextColor(getColor(R.color.dim));
        command.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        command.setTypeface(Typeface.MONOSPACE);
        command.setSingleLine(true);
        command.setEllipsize(android.text.TextUtils.TruncateAt.MIDDLE);
        command.setPadding(0, dp(6), 0, 0);
        card.addView(command);

        TextView meta = new TextView(this);
        meta.setText(info.cols + "×" + info.rows + "   ·   " + shortPath(info.cwd));
        meta.setTextColor(getColor(R.color.dim));
        meta.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        meta.setSingleLine(true);
        meta.setEllipsize(android.text.TextUtils.TruncateAt.MIDDLE);
        meta.setPadding(0, dp(4), 0, 0);
        card.addView(meta);

        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.setMargins(0, 0, 0, dp(10));
        card.setLayoutParams(params);
        return card;
    }

    /** A Windows path is mostly prefix; the last two segments are the useful part. */
    private static String shortPath(String path) {
        if (path == null) return "";
        String[] parts = path.split("[\\\\/]");
        if (parts.length < 2) return path;
        return "…\\" + parts[parts.length - 2] + "\\" + parts[parts.length - 1];
    }

    // -------------------------------------------------------------- sheets

    /** The ⋯ menu: what it offers depends on whether a terminal is open. */
    private void showMenu() {
        if (terminalOpen()) showSessionSheet();
        else showAppSheet();
    }

    private void showAppSheet() {
        Sheet sheet = new Sheet(this, "code-mirror");

        sheet.label("servers");
        for (int i = 0; i < servers.all().size(); i++) {
            final int index = i;
            Servers.Server server = servers.all().get(i);
            sheet.row(server.displayName(), server.base, index == servers.currentIndex(),
                    () -> {
                        servers.select(index);
                        useCurrentServer();
                        showHome();
                        sheet.dismiss();
                    },
                    "✎", () -> {
                        sheet.dismiss();
                        editServer(index);
                    });
        }
        sheet.row("＋  add server", null, false, () -> {
            sheet.dismiss();
            editServer(-1);
        });

        sheet.label("appearance");
        LinearLayout themes = sheet.chipRow();
        for (int mode : new int[]{Theme.SYSTEM, Theme.LIGHT, Theme.DARK}) {
            sheet.chip(themes, Theme.label(mode), Theme.mode(this) == mode, () -> {
                sheet.dismiss();
                // recreate() so the palette re-inflates: colours are resolved at
                // inflation, and half of them are already on screen.
                Theme.setMode(this, mode);
                recreate();
            });
        }

        sheet.label("terminal");
        LinearLayout termThemes = sheet.chipRow();
        for (int mode : new int[]{Theme.TERMINAL_DARK, Theme.TERMINAL_LIGHT, Theme.TERMINAL_FOLLOW}) {
            sheet.chip(termThemes, Theme.terminalLabel(mode), Theme.terminalMode(this) == mode, () -> {
                Theme.setTerminalMode(this, mode);
                sheet.dismiss();
                recreate();
            });
        }
        sheet.text("Most TUIs — Claude Code included — are written for a dark terminal, "
                + "so this stays dark even in a light app unless you say otherwise.");
        sheet.row("font size", textSizeSp + "sp  ·  tap to change", false, () -> {
            sheet.dismiss();
            showFontSheet();
        });

        sheet.show();
    }

    /**
     * The open session's controls.
     *
     * Size first, because "it does not fit my phone" is the thing most likely to
     * be wrong, and the daemon owns the answer: a client can only report its
     * geometry, so reshaping is an explicit request rather than a side effect.
     */
    private void showSessionSheet() {
        if (openSession == null) return;
        Sheet sheet = new Sheet(this, openSession.name);

        int cols = session() != null && session().getEmulator() != null ? session().getEmulator().mColumns : openSession.cols;
        int rows = session() != null && session().getEmulator() != null ? session().getEmulator().mRows : openSession.rows;
        sheet.text(cols + "×" + rows
                + (peers > 1 ? "   ·   " + peers + " watching" : "")
                + "\n" + openSession.command
                + "\n" + openSession.cwd);

        sheet.label("size");
        sheet.row(followThisDevice ? "✓  follow this device" : "follow this device",
                followThisDevice
                        ? "the session is reshaped for this screen whenever you attach"
                        : "leave the session's own size alone when attaching",
                followThisDevice,
                () -> {
                    followThisDevice = !followThisDevice;
                    prefs().edit().putBoolean(KEY_FOLLOW_DEVICE, followThisDevice).apply();
                    if (followThisDevice && socket() != null) socket().setPolicy("latest");
                    sheet.dismiss();
                });
        sheet.row("fit to this phone", "make the session " + gridCols() + "×" + gridRows() + " and hold it", false,
                () -> {
                    socket().setSize(gridCols(), gridRows());
                    sheet.dismiss();
                });
        sheet.row("follow whoever is using it", "the session wears the shape of the last client to type", false,
                () -> {
                    socket().setPolicy("latest");
                    sheet.dismiss();
                });

        sheet.label("notifications");
        sheet.row(muted ? "✓  muted" : "mute this session",
                muted ? "it will not notify anyone until you unmute it"
                      : "stop it buzzing phones — the activity feed keeps working",
                muted,
                () -> {
                    socket().setMuted(!muted);
                    sheet.dismiss();
                });

        sheet.label("scrolling");
        sheet.row(forceMouse ? "✓  force mouse reporting" : "force mouse reporting",
                "for a TUI whose own request never arrived — psmux passes it through to the agent",
                forceMouse,
                () -> {
                    setForceMouse(!forceMouse);
                    sheet.dismiss();
                });

        sheet.label("terminal");
        sheet.row("font size", textSizeSp + "sp", false, () -> {
            sheet.dismiss();
            showFontSheet();
        });
        sheet.row("redraw", "ask the daemon for the screen again", false, () -> {
            socket().refresh();
            sheet.dismiss();
        });

        boolean isAttach = openSession.command != null && ATTACH_COMMAND.matcher(openSession.command).matches();
        sheet.danger(isAttach ? "detach from psmux" : "terminate session", () -> {
            sheet.dismiss();
            confirmKill(openSession);
        });
        sheet.show();
    }

    private void showFontSheet() {
        Sheet sheet = new Sheet(this, "font size");
        sheet.text("A smaller font means more columns. The terminal behind this sheet updates as you go.");
        sheet.stepper(() -> textSizeSp + "sp",
                () -> setFontSize(textSizeSp - 1),
                () -> setFontSize(textSizeSp + 1));

        // The font decides what this phone can show; the daemon decides what the
        // session actually is. When they disagree — a `pinned` session, or one
        // shaped by a desktop — no font makes the screen fit, and saying so is
        // more use than letting someone hunt for the size that works.
        if (terminalOpen() && session() != null && session().getEmulator() != null) {
            int sessionCols = session().getEmulator().mColumns;
            int sessionRows = session().getEmulator().mRows;
            if (sessionCols != gridCols() || sessionRows != gridRows()) {
                sheet.label("this does not fit");
                sheet.row("reshape the session to " + gridCols() + "×" + gridRows(),
                        "it is " + sessionCols + "×" + sessionRows + " now, which is why the screen does not line up",
                        false,
                        () -> {
                            socket().setSize(gridCols(), gridRows());
                            sheet.dismiss();
                        });
                sheet.row("let it follow whoever is using it",
                        "then picking up the phone makes it phone-shaped by itself",
                        false,
                        () -> {
                            socket().setPolicy("latest");
                            sheet.dismiss();
                        });
            }
        }

        sheet.primary("done", sheet::dismiss);
        sheet.show();
    }

    /** Add a daemon, or edit one. `index` of -1 means a new one. */
    private void editServer(int index) {
        Servers.Server existing = index >= 0 && index < servers.all().size() ? servers.all().get(index) : null;
        Sheet sheet = new Sheet(this, existing == null ? "add server" : "edit server");
        sheet.text("The machine running `code-mirror`. Over USB you can use 127.0.0.1 with `adb reverse`; on Wi-Fi use its LAN address.");

        EditText label = sheet.field("name — optional, e.g. desktop", existing == null ? "" : existing.label);
        EditText address = sheet.field("http://192.168.1.20:4577", existing == null ? "http://" : existing.base);
        EditText token = sheet.field("token — only if the daemon has one", existing == null ? "" : existing.token);

        sheet.primary("save", () -> {
            Servers.Server server = new Servers.Server(
                    label.getText().toString().trim(),
                    address.getText().toString().trim(),
                    token.getText().toString().trim());
            if (server.base.isEmpty() || server.base.equals("http://")) return;
            if (existing == null) servers.add(server);
            else servers.replace(index, server);
            useCurrentServer();
            showHome();
            sheet.dismiss();
        });

        if (existing != null) {
            sheet.danger("remove this server", () -> {
                servers.remove(index);
                daemon = servers.isEmpty() ? null : servers.currentServer().daemon();
                sessions.clear();
                showHome();
                sheet.dismiss();
            });
        }
        sheet.show();
    }

    // ------------------------------------------------------------ sessions

    private void useCurrentServer() {
        Servers.Server server = servers.currentServer();
        if (server == null) return;
        daemon = server.daemon();
        loadError = null;
        setSubtitle(server.displayName());
        loadSessions();
    }

    private void loadSessions() {
        daemon.listSessions(new Daemon.SessionsCallback() {
            @Override
            public void onSessions(List<Daemon.SessionInfo> found) {
                runOnUiThread(() -> {
                    loadError = null;
                    sessions.clear();
                    sessions.addAll(found);
                    // Never opened automatically: which session to watch is a
                    // decision, made by whoever picked up the phone.
                    if (!terminalOpen()) renderHome();
                });
            }

            @Override
            public void onError(String message) {
                runOnUiThread(() -> {
                    loadError = message;
                    if (!terminalOpen()) renderHome();
                });
            }
        });
    }

    private void connect(Daemon.SessionInfo info) {
        if (service == null) {
            // Bound in onStart; remember what to open once the binder arrives.
            pendingConnect = info;
            startService(new android.content.Intent(this, MirrorService.class));
            return;
        }
        openSession = info;
        muted = false;
        peers = 0;
        titleView.setText(info.name);
        setSubtitle("attaching…");
        activityView.setVisibility(View.GONE);
        // A fresh terminal has no modes at all, so the SGR decision is open again.
        sgrSetForTracking = false;

        // Started as well as bound: a bound-only service dies with the last
        // client, which is exactly the moment this needs to keep running.
        startService(new android.content.Intent(this, MirrorService.class));
        service.connect(daemon, info, 4000);
        terminalView.attachSession(service.session());
        showTerminal();
    }

    /**
     * Starting a session from the phone.
     *
     * The daemon says what the choices are — its own cwd, the directories
     * sessions already run in, the runners installed there, the psmux sessions
     * waiting — because a phone cannot know what a Windows machine's paths are
     * called, and typing one on a phone keyboard is the difference between a
     * feature and a thing nobody uses.
     */
    private void openNewSession() {
        daemon.loadDefaults(new Daemon.DefaultsCallback() {
            @Override
            public void onDefaults(Daemon.Defaults defaults) {
                runOnUiThread(() -> showNewSessionSheet(defaults));
            }

            @Override
            public void onError(String message) {
                runOnUiThread(() -> Toast.makeText(MainActivity.this, message, Toast.LENGTH_LONG).show());
            }
        });
    }

    private void showNewSessionSheet(Daemon.Defaults defaults) {
        Sheet sheet = new Sheet(this, "new session");

        EditText command = sheet.field("command", "");
        EditText cwd = sheet.field("directory", defaults.dirs.isEmpty() ? defaults.cwd : defaults.dirs.get(0));
        EditText name = sheet.field("name — optional", "");

        sheet.label("run");
        LinearLayout runners = sheet.chipRow();
        for (Daemon.Runner runner : defaults.runners) {
            sheet.chip(runners, runner.label, false,
                    () -> command.setText(renderCommand(runner.command, runner.args)));
        }

        if (!defaults.psmuxSessions.isEmpty()) {
            sheet.label("attach to psmux");
            LinearLayout row = sheet.chipRow();
            String exe = null;
            for (Daemon.Runner runner : defaults.runners) {
                if ("psmux".equals(runner.id)) exe = runner.command;
            }
            for (Daemon.PsmuxSession target : defaults.psmuxSessions) {
                final String psmux = exe;
                // Marked rather than hidden: psmux shrinks a session to its
                // smallest client, so joining one a desktop is watching reshapes
                // the desktop's view too.
                sheet.chip(row, target.attached ? target.name + " ●" : target.name, false, () -> {
                    command.setText(renderCommand(psmux, Arrays.asList("attach", "-t", target.name)));
                    if (name.getText().length() == 0) name.setText("psmux-" + target.name);
                });
            }
        }

        if (!defaults.runners.isEmpty()) {
            Daemon.Runner first = defaults.runners.get(0);
            command.setText(renderCommand(first.command, first.args));
        }

        sheet.primary("start", () -> {
            List<String> argv = splitCommand(command.getText().toString().trim());
            if (argv.isEmpty()) return;
            String exe = argv.remove(0);
            sheet.dismiss();
            // Born the shape of this screen rather than 120×32 and an immediate
            // reflow.
            daemon.createSession(cwd.getText().toString().trim(), name.getText().toString().trim(),
                    exe, argv, gridCols(), gridRows(), new Daemon.SessionsCallback() {
                        @Override
                        public void onSessions(List<Daemon.SessionInfo> found) {
                            runOnUiThread(() -> {
                                sessions.clear();
                                sessions.addAll(found);
                                renderHome();
                                // Open what was just started, which is the only
                                // reason to have started it.
                                if (!found.isEmpty()) connect(found.get(found.size() - 1));
                            });
                        }

                        @Override
                        public void onError(String message) {
                            runOnUiThread(() -> Toast.makeText(MainActivity.this, message, Toast.LENGTH_LONG).show());
                        }
                    });
        });
        sheet.show();
    }

    /**
     * Ending a session, which is not the same as leaving one.
     *
     * Measured: killing a mirror session that is a `psmux attach` leaves the
     * psmux session in `ls` and clears its `(attached)` flag. The multiplexer
     * outlives its client, so the word changes — "terminate" implies the
     * opposite of what happens, and a button nobody dares press is not there.
     */
    private void confirmKill(Daemon.SessionInfo info) {
        boolean isAttach = info.command != null && ATTACH_COMMAND.matcher(info.command).matches();
        Sheet sheet = new Sheet(this, info.name);
        sheet.text(isAttach
                ? "Detaching closes this mirror. The psmux session keeps running and can be attached again."
                : "This ends the session and whatever it is running. Other clients watching it are disconnected.");
        sheet.danger(isAttach ? "detach" : "terminate", () -> {
            sheet.dismiss();
            boolean wasOpen = openSession != null && openSession.id.equals(info.id);
            daemon.killSession(info.id, new Daemon.SessionsCallback() {
                @Override
                public void onSessions(List<Daemon.SessionInfo> found) {
                    runOnUiThread(() -> {
                        sessions.clear();
                        sessions.addAll(found);
                        if (wasOpen) showHome();
                        else renderHome();
                    });
                }

                @Override
                public void onError(String message) {
                    runOnUiThread(() -> Toast.makeText(MainActivity.this, message, Toast.LENGTH_LONG).show());
                }
            });
        });
        sheet.show();
    }

    // ------------------------------------------------------------- key bar

    /**
     * Two rows of eight, sized to the screen.
     *
     * A scrolling strip hides its own ends and the keys past the edge are never
     * found. The arrows form a real cross — ↑ directly above ↓, ← and → either
     * side — so the bar is something to reach for rather than read.
     *
     * The symbols are here rather than left to a long-press: `/`, `|` and `-`
     * are how paths, pipes and flags get typed, and a soft keyboard buries all
     * three behind its symbol page.
     */
    private void buildKeyBar() {
        LinearLayout row1 = findViewById(R.id.keyrow1);
        LinearLayout row2 = findViewById(R.id.keyrow2);
        extraKeys = findViewById(R.id.extrakeys);

        addKey(row1, "esc", v -> sendKey(KeyEvent.KEYCODE_ESCAPE));
        addKey(row1, "/", v -> sendChar('/'));
        addKey(row1, "|", v -> sendChar('|'));
        addKey(row1, "-", v -> sendChar('-'));
        addKey(row1, "↑", v -> sendKey(KeyEvent.KEYCODE_DPAD_UP));
        addKey(row1, "home", v -> sendKey(KeyEvent.KEYCODE_MOVE_HOME));
        addKey(row1, "end", v -> sendKey(KeyEvent.KEYCODE_MOVE_END));
        addKey(row1, "pgup", v -> sendKey(KeyEvent.KEYCODE_PAGE_UP));
        addKey(row1, "⋯", v -> toggleExtraKeys());

        addKey(row2, "tab", v -> sendKey(KeyEvent.KEYCODE_TAB));
        modButtons[CTRL] = addToggle(row2, "ctrl", CTRL);
        modButtons[ALT] = addToggle(row2, "alt", ALT);
        addKey(row2, "←", v -> sendKey(KeyEvent.KEYCODE_DPAD_LEFT));
        addKey(row2, "↓", v -> sendKey(KeyEvent.KEYCODE_DPAD_DOWN));
        addKey(row2, "→", v -> sendKey(KeyEvent.KEYCODE_DPAD_RIGHT));
        addKey(row2, "pgdn", v -> sendKey(KeyEvent.KEYCODE_PAGE_DOWN));
        // Tapping the terminal raises the keyboard only when the program is not
        // taking the tap, so there has to be a way that always works — and the
        // same key puts it away again, because a keyboard covering half the
        // screen is the commonest reason to want it gone.
        addKey(row2, "⌨", v -> toggleKeyboard());
        addKey(row2, "⏎", v -> sendKey(KeyEvent.KEYCODE_ENTER));

        buildExtraKeys();
    }

    /**
     * Two rows behind `⋯`: the punctuation worth having, and the chords that get
     * typed daily.
     *
     * The symbols are the ones a phone keyboard buries two taps deep and a path,
     * a glob or a JSON blob needs several of per line. The rest of ASCII is not
     * here on purpose — `!@#$%^&*()` are one tap away on the symbol page and a
     * bar that lists everything is a bar nobody scans.
     *
     * The chords are what this app is actually used for. Claude Code: Shift+Tab
     * cycles the permission mode, Ctrl+C cancels, Ctrl+D exits, Ctrl+L clears,
     * Ctrl+R toggles verbose output. psmux: Ctrl+B is the prefix, so `^Bd`
     * detaches and `^B[` enters copy mode — the two things anyone does from a
     * phone, and both are two-keystroke sequences no single key can express.
     */
    private void buildExtraKeys() {
        LinearLayout container = (LinearLayout) extraKeys;

        LinearLayout symbols = new LinearLayout(this);
        symbols.setOrientation(LinearLayout.HORIZONTAL);
        for (String symbol : new String[]{"`", "~", "[", "]", "{", "}", "\\", "\"", "'"}) {
            final int codePoint = symbol.codePointAt(0);
            addKey(symbols, symbol, v -> sendChar(codePoint));
        }
        container.addView(symbols);

        LinearLayout chords = new LinearLayout(this);
        chords.setOrientation(LinearLayout.HORIZONTAL);
        // Shift+Tab is CBT — `ESC[Z` — not tab with a modifier bit, which is why
        // it is written out rather than sent as a KeyEvent with META_SHIFT_ON.
        addKey(chords, "⇧⇥", v -> sendSequence("\033[Z"));
        addKey(chords, "^C", v -> sendSequence("\003"));
        addKey(chords, "^D", v -> sendSequence("\004"));
        addKey(chords, "^L", v -> sendSequence("\014"));
        addKey(chords, "^R", v -> sendSequence("\022"));
        addKey(chords, "^Z", v -> sendSequence("\032"));
        addKey(chords, "^B", v -> sendSequence("\002"));
        addKey(chords, "^Bd", v -> sendSequence("\002d"));
        addKey(chords, "^B[", v -> sendSequence("\002["));
        container.addView(chords);
    }

    private void toggleExtraKeys() {
        extraKeys.setVisibility(extraKeys.getVisibility() == View.VISIBLE ? View.GONE : View.VISIBLE);
    }

    private TextView barButton(String label) {
        TextView button = new TextView(this);
        button.setText(label);
        button.setTextColor(getColor(R.color.fg));
        button.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        button.setBackground(getDrawable(R.drawable.bg_key));
        button.setPadding(0, spToPx(9), 0, spToPx(9));
        button.setGravity(Gravity.CENTER);
        button.setIncludeFontPadding(false);
        button.setClickable(true);
        button.setFocusable(false);
        return button;
    }

    /** Equal shares, so the eight columns line up between the rows. */
    private static LinearLayout.LayoutParams keyParams() {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        params.setMargins(3, 3, 3, 3);
        return params;
    }

    private void addKey(LinearLayout row, String label, View.OnClickListener onClick) {
        TextView button = barButton(label);
        button.setOnClickListener(v -> {
            onClick.onClick(v);
            terminalView.requestFocus();
        });
        row.addView(button, keyParams());
    }

    /** off → armed for one key → locked → off. */
    private TextView addToggle(LinearLayout row, String label, int mod) {
        TextView button = barButton(label);
        button.setOnClickListener(v -> {
            if (modLocked[mod]) {
                modLocked[mod] = false;
                modOn[mod] = false;
            } else if (modOn[mod]) {
                modLocked[mod] = true;
            } else {
                modOn[mod] = true;
            }
            renderMod(mod);
            terminalView.requestFocus();
        });
        row.addView(button, keyParams());
        return button;
    }

    private void renderMod(int mod) {
        TextView button = modButtons[mod];
        if (button == null) return;
        button.setBackground(getDrawable(modLocked[mod] ? R.drawable.bg_key_locked
                : modOn[mod] ? R.drawable.bg_key_on : R.drawable.bg_key));
        button.setTextColor(getColor(modLocked[mod] ? R.color.panel
                : modOn[mod] ? R.color.accent_text : R.color.fg));
    }

    /**
     * Release whatever was armed, now that it has been used.
     *
     * Called after every key this app sends and every character the IME hands
     * over — the whole point of the armed state is that it lasts exactly one
     * keystroke. A locked modifier survives, which is what makes it locked.
     */
    private void consumeMods() {
        for (int mod = 0; mod < modOn.length; mod++) {
            if (modOn[mod] && !modLocked[mod]) {
                modOn[mod] = false;
                renderMod(mod);
            }
        }
    }

    /**
     * Send a key through the view rather than encoding it here.
     *
     * `Ctrl+Left` is `ESC[1;5D`, a different sequence from `ESC[D` and not an
     * escape-prefixed version of it — and which one is right depends on whether
     * the program asked for application cursor keys. The view knows that.
     */
    private void sendKey(int keyCode) {
        long now = android.os.SystemClock.uptimeMillis();
        int meta = 0;
        if (modOn[CTRL]) meta |= KeyEvent.META_CTRL_ON | KeyEvent.META_CTRL_LEFT_ON;
        if (modOn[ALT]) meta |= KeyEvent.META_ALT_ON | KeyEvent.META_ALT_LEFT_ON;
        terminalView.dispatchKeyEvent(new KeyEvent(now, now, KeyEvent.ACTION_DOWN, keyCode, 0, meta));
        terminalView.dispatchKeyEvent(new KeyEvent(now, now, KeyEvent.ACTION_UP, keyCode, 0, meta));
        consumeMods();
    }

    /**
     * Bytes straight to the far side's pty, for chords no single key expresses.
     *
     * `^Bd` is two keystrokes — psmux's prefix and then `d` — and a key bar that
     * could only send one at a time would leave detaching as a three-tap dance
     * with a sticky modifier in the middle.
     */
    private void sendSequence(String bytes) {
        if (session() != null) session().write(bytes);
        consumeMods();
        terminalView.requestFocus();
    }

    /** With `ctrl` armed, `/` is not `/` but 0x1f — the view applies that. */
    private void sendChar(int codePoint) {
        terminalView.inputCodePoint(0, codePoint, false, false);
        consumeMods();
    }

    private void showKeyboard() {
        terminalView.requestFocus();
        InputMethodManager imm = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
        if (imm != null) imm.showSoftInput(terminalView, InputMethodManager.SHOW_IMPLICIT);
    }

    /**
     * Show the keyboard, or put it away.
     *
     * `toggleSoftInput` is deprecated and unreliable about which way it goes, so
     * this asks the window insets what is actually on screen and does the other
     * thing. Insets are the only source of truth here: `isAcceptingText()` is
     * true whether or not the keyboard is visible.
     */
    private void toggleKeyboard() {
        WindowInsetsCompat insets = ViewCompat.getRootWindowInsets(terminalView);
        boolean visible = insets != null && insets.isVisible(WindowInsetsCompat.Type.ime());
        WindowInsetsControllerCompat controller =
                WindowCompat.getInsetsController(getWindow(), terminalView);
        if (visible) {
            controller.hide(WindowInsetsCompat.Type.ime());
        } else {
            terminalView.requestFocus();
            controller.show(WindowInsetsCompat.Type.ime());
        }
    }

    /** What this view can show, which is what "fit to this phone" means. */
    private int gridCols() {
        return session() != null && session().getReportedColumns() > 0 ? session().getReportedColumns() : 80;
    }

    private int gridRows() {
        return session() != null && session().getReportedRows() > 0 ? session().getReportedRows() : 24;
    }

    private void setFontSize(int sp) {
        if (sp < MIN_TEXT_SIZE_SP || sp > MAX_TEXT_SIZE_SP) return;
        textSizeSp = sp;
        prefs().edit().putInt(KEY_TEXT_SIZE, textSizeSp).apply();
        // Re-measures and reports the new grid on its own: a bigger font means
        // fewer columns, and the daemon is told so.
        terminalView.setTextSize(spToPx(textSizeSp));
        // updateSize() parks the view at the bottom of the buffer and leaves it
        // there. Until the daemon answers with a grid the emulator is still the
        // old shape, so the rows on screen are a different count from the rows
        // the view can draw — which is the gap at the bottom. Re-running the
        // scroll maths against the new metrics closes it.
        terminalView.onScreenUpdated();
    }

    // ------------------------------------------------------ MirrorSocket.Events

    @Override
    public void onHello(String sessionName, int cols, int rows) {
        // "Whoever is using it" is this phone, right now. `latest` is the policy
        // that means exactly that, and it is the honest way to get a session
        // shaped for a screen: not a geometry typed once and then pinned, which
        // goes stale the moment the keyboard opens or the phone is turned.
        //
        // Sent on every attach rather than once, because a session pinned by an
        // older client — or by this app's own "fit to this phone" — stays pinned
        // until something says otherwise.
        if (followThisDevice && socket() != null) socket().setPolicy("latest");
        titleView.setText(sessionName);
        setSubtitle(null);
        if (session().applyRemoteSize(cols, rows)) socket().refresh();
    }

    /**
     * A grid that actually changed means the screen was just reflowed into a
     * different width, and reflowed text is not the same picture. Ask for it
     * again; the snapshot goes only to this client, so nobody else flickers.
     */
    @Override
    public void onResized(int cols, int rows) {
        setSubtitle(null);
        if (session().applyRemoteSize(cols, rows)) socket().refresh();
    }

    @Override
    public void onMuted(boolean value) {
        muted = value;
    }

    @Override
    public void onPeers(int count) {
        peers = count;
        if (count > 1) {
            setSubtitle(count + " watching");
        }
    }

    @Override
    public void onRefused(String reason) {
        Toast.makeText(this, reason, Toast.LENGTH_LONG).show();
    }

    /**
     * What the session is doing right now, when there is an adapter saying so.
     *
     * A derived state has to say how it was derived: transcript-inferred
     * idleness is a guess from silence, not an observation, and presenting a
     * heuristic as a fact is what the event layer exists to avoid.
     */
    @Override
    public void onState(String status, String message, boolean inferred, String unavailable) {
        // No adapter, no conversation: a plain shell has nothing to read, and
        // offering an empty chat view would be inventing a feature.
        viewToggle.setVisibility(status == null ? View.GONE : View.VISIBLE);
        if (status == null) {
            activityView.setVisibility(View.GONE);
            if (chatOpen) setChatOpen(false);
            return;
        }
        boolean waiting = "awaiting-input".equals(status);
        StringBuilder text = new StringBuilder(waiting ? "⚠  " : "●  ");
        text.append(status);
        if (message != null && !message.isEmpty()) text.append("   ").append(message);
        if (inferred) text.append("   (inferred)");
        if (unavailable != null && !unavailable.isEmpty()) text.append("   — ").append(unavailable);
        activityView.setText(text);
        activityView.setTextColor(getColor(waiting ? R.color.accent_text : R.color.dim));
        activityView.setVisibility(View.VISIBLE);
    }

    @Override
    public void onClosed(String reason) {
        if (terminalOpen()) setSubtitle(reason);
    }

    // ------------------------------------------------------ TerminalViewClient

    @Override
    public float onScale(float scale) {
        if (scale < 0.9f || scale > 1.1f) {
            setFontSize(textSizeSp + (scale > 1f ? 1 : -1));
            return 1.0f;
        }
        return scale;
    }

    @Override
    public void onSingleTapUp(MotionEvent e) {
        showKeyboard();
    }

    @Override
    public boolean shouldBackButtonBeMappedToEscape() {
        return false;
    }

    /**
     * The reason this client is native.
     *
     * True presents the view to the IME as a password field, which every
     * keyboard treats as "no composition, no suggestions, no learning". Without
     * it a phone keyboard holds keystrokes until a space and the terminal
     * receives nothing in the meantime.
     */
    @Override
    public boolean shouldEnforceCharBasedInput() {
        return true;
    }

    @Override
    public boolean shouldUseCtrlSpaceWorkaround() {
        return false;
    }

    @Override
    public boolean isTerminalViewSelected() {
        return true;
    }

    @Override
    public void copyModeChanged(boolean copyMode) {
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent e, TerminalSession session) {
        return false;
    }

    @Override
    public boolean onKeyUp(int keyCode, KeyEvent e) {
        return false;
    }

    @Override
    public boolean onLongPress(MotionEvent event) {
        return false;
    }

    @Override
    public boolean readControlKey() {
        return modOn[CTRL];
    }

    @Override
    public boolean readAltKey() {
        return modOn[ALT];
    }

    @Override
    public boolean readShiftKey() {
        return false;
    }

    @Override
    public boolean readFnKey() {
        return false;
    }

    /**
     * A character came from the IME. The view has already read the modifiers and
     * applied them, so releasing an armed one here affects the *next* keystroke —
     * which is exactly the contract.
     */
    @Override
    public boolean onCodePoint(int codePoint, boolean ctrlDown, TerminalSession session) {
        consumeMods();
        return false;
    }

    @Override
    public void onEmulatorSet() {
    }

    // ------------------------------------------------- MirrorService.Listener

    @Override
    public void onScreenChanged() {
        ensureSgr();
        // A snapshot rebuilds the screen and every mode with it, so a forced
        // mode has to be re-asserted once the program's own modes settle.
        if (forceMouse && session() != null && session().getEmulator() != null
                && !session().getEmulator().isMouseTrackingActive()) {
            applyMouseMode();
        }
        terminalView.onScreenUpdated();
    }

    /**
     * The far side exited. Back to the list rather than a dead terminal nobody
     * can type into.
     */
    @Override
    public void onSessionFinished() {
        String name = openSession == null ? "session" : openSession.name;
        Toast.makeText(this, name + " exited", Toast.LENGTH_SHORT).show();
        showHome();
    }

    /**
     * Give mouse reports the SGR encoding whenever anything is tracking the mouse.
     *
     * ConPTY forwards the *tracking* mode and drops the *encoding* one, so a
     * client that answered in the legacy X10 encoding while the program waited
     * for SGR would scroll nothing at all. Written only on the transition: this
     * runs on every screen update.
     */
    private void ensureSgr() {
        if (session() == null) return;
        com.termux.terminal.TerminalEmulator emulator = session().getEmulator();
        if (emulator == null) return;
        boolean tracking = emulator.isMouseTrackingActive();
        if (tracking == sgrSetForTracking) return;
        sgrSetForTracking = tracking;
        if (!tracking || emulator.isMouseSgrActive()) return;
        writeLocal("[?1006h");
    }

    /** A mode sequence into this client's own terminal, never to the far side. */
    private void writeLocal(String sequence) {
        if (session() == null) return;
        byte[] bytes = sequence.getBytes(java.nio.charset.StandardCharsets.UTF_8);
        session().onRemoteData(bytes, bytes.length);
    }

    /**
     * Turn mouse reporting on for a program that never asked for it.
     *
     * A one-shot case: psmux asks for `?1003h` itself and the emulator now
     * implements it, so this is for a TUI whose own request never arrived. It
     * stays a toggle because a program that does not want mouse reports gets
     * `ESC[<64;8;4M` typed into it, which is worse than a scroll that does
     * nothing.
     */
    private void setForceMouse(boolean on) {
        forceMouse = on;
        prefs().edit().putBoolean(KEY_FORCE_MOUSE, on).apply();
        applyMouseMode();
    }

    private void applyMouseMode() {
        if (session() == null || session().getEmulator() == null) return;
        if (!forceMouse) {
            writeLocal(MOUSE_OFF);
            sgrSetForTracking = false;
            ensureSgr();
            return;
        }
        // Never downgrade: writing `?1002h` over a program's `?1003h` would turn
        // "any movement" into "drag only".
        writeLocal(session().getEmulator().isMouseTrackingActive() ? "[?1006h" : MOUSE_ON);
    }

    // TerminalViewClient wants these too; with key logging on they are the only
    // record of what the IME actually handed over.
    @Override
    public void logError(String tag, String message) {
        android.util.Log.e(tag, message);
    }

    @Override
    public void logWarn(String tag, String message) {
        android.util.Log.w(tag, message);
    }

    @Override
    public void logInfo(String tag, String message) {
        android.util.Log.i(tag, message);
    }

    @Override
    public void logDebug(String tag, String message) {
        android.util.Log.d(tag, message);
    }

    @Override
    public void logVerbose(String tag, String message) {
        android.util.Log.v(tag, message);
    }

    @Override
    public void logStackTraceWithMessage(String tag, String message, Exception e) {
        android.util.Log.e(tag, message, e);
    }

    @Override
    public void logStackTrace(String tag, Exception e) {
        android.util.Log.e(tag, "", e);
    }

    // ---------------------------------------------------------------- argv

    /**
     * Render argv so that splitting it again gives argv back. Almost every
     * interesting path on Windows is under "Program Files", so an unquoted one
     * becomes a command called `C:\Program` with three arguments.
     */
    private static String renderCommand(String exe, List<String> args) {
        StringBuilder out = new StringBuilder(quote(exe));
        for (String arg : args) out.append(' ').append(quote(arg));
        return out.toString();
    }

    private static String quote(String part) {
        return part != null && part.contains(" ") ? "\"" + part + "\"" : String.valueOf(part);
    }

    /** Windows paths are full of backslashes, so only split on unquoted spaces. */
    private static List<String> splitCommand(String line) {
        List<String> out = new ArrayList<>();
        Matcher m = Pattern.compile("\"[^\"]*\"|\\S+").matcher(line);
        while (m.find()) {
            String part = m.group();
            if (part.startsWith("\"") && part.endsWith("\"") && part.length() > 1) {
                part = part.substring(1, part.length() - 1);
            }
            out.add(part);
        }
        return out;
    }
}
