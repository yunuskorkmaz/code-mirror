package dev.codemirror.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.os.Binder;
import android.os.Build;
import android.os.IBinder;

import androidx.annotation.NonNull;

import com.termux.terminal.TerminalSession;
import com.termux.terminal.TerminalSessionClient;

/**
 * Where the connection lives.
 *
 * The session used to belong to the Activity, which meant the socket died with
 * the screen: lock the phone, come back, and the terminal had to be re-attached
 * — a snapshot, a reflow, and whatever happened in between seen only as its
 * aftermath. That is the opposite of what a mirror is for. The whole point is
 * that the session outlives its viewers, and a client that cannot survive a
 * screen going off is not really watching it.
 *
 * So the socket, the emulator and the session state are the service's, and the
 * Activity is a view onto them. It binds, draws, and unbinds; the service keeps
 * reading.
 *
 * This is also what makes notifications simple. The service is already holding
 * the `state` frames, so an alert is a local notification rather than a push:
 * no FCM, no registration, no server-side keys. The trade is Android's mandatory
 * ongoing notification, which is honest — something *is* running.
 */
public class MirrorService extends Service implements MirrorSocket.Events, TerminalSessionClient {

    /** What the Activity wants to hear about; null whenever nothing is on screen. */
    public interface Listener {
        void onScreenChanged();

        void onHello(String sessionName, int cols, int rows);

        void onResized(int cols, int rows);

        void onPeers(int count);

        void onMuted(boolean muted);

        void onState(String status, String message, boolean inferred, String unavailable);

        /** The conversation grew, or was replaced wholesale by `hello`'s history. */
        void onEvents(java.util.List<ChatEvent> events, boolean replace);

        void onRefused(String reason);

        void onClosed(String reason);

        void onSessionFinished();
    }

    public class LocalBinder extends Binder {
        public MirrorService service() {
            return MirrorService.this;
        }
    }

    private static final String CHANNEL_ONGOING = "session";
    private static final String CHANNEL_ALERTS = "alerts";
    private static final int ONGOING_ID = 1;
    private static final int ALERT_ID = 2;

    private final IBinder binder = new LocalBinder();
    private Listener listener;

    private TerminalSession session;
    private MirrorSocket socket;
    private Daemon daemon;
    private Daemon.SessionInfo info;
    private boolean muted;
    private int peers;
    private String lastStatus;
    /**
     * The conversation so far, kept by the service rather than the Activity.
     *
     * Same reason the socket is here: the phone goes in a pocket, the agent
     * keeps working, and coming back should show what happened rather than a
     * gap. Bounded because a long run is thousands of tool calls and this is a
     * phone.
     */
    private static final int MAX_EVENTS = 500;
    private final java.util.ArrayList<ChatEvent> events = new java.util.ArrayList<>();

    @Override
    public void onCreate() {
        super.onCreate();
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            // Two channels, because they are two different interruptions. The
            // ongoing one is furniture and must never make a sound; the alert is
            // the entire reason to carry the phone.
            NotificationChannel ongoing = new NotificationChannel(
                    CHANNEL_ONGOING, "Attached session", NotificationManager.IMPORTANCE_LOW);
            ongoing.setShowBadge(false);
            manager.createNotificationChannel(ongoing);

            NotificationChannel alerts = new NotificationChannel(
                    CHANNEL_ALERTS, "Waiting for you", NotificationManager.IMPORTANCE_HIGH);
            alerts.setDescription("When an agent stops and needs an answer");
            manager.createNotificationChannel(alerts);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        startForeground(ONGOING_ID, ongoingNotification());
        // Not sticky: a service restarted by the system with no session to
        // attach to would be an ongoing notification about nothing.
        return START_NOT_STICKY;
    }

    @NonNull
    @Override
    public IBinder onBind(Intent intent) {
        return binder;
    }

    @Override
    public void onDestroy() {
        super.onDestroy();
        if (session != null) session.finishIfRunning();
        session = null;
        socket = null;
    }

    // ----------------------------------------------------------- the session

    public void setListener(Listener listener) {
        this.listener = listener;
    }

    public TerminalSession session() {
        return session;
    }

    public Daemon.SessionInfo info() {
        return info;
    }

    public MirrorSocket socket() {
        return socket;
    }

    public boolean isMuted() {
        return muted;
    }

    public int peers() {
        return peers;
    }

    public boolean isAttached() {
        return session != null;
    }

    public java.util.List<ChatEvent> events() {
        return events;
    }

    @Override
    public void onEvents(java.util.List<ChatEvent> incoming, boolean replace) {
        if (replace) events.clear();
        events.addAll(incoming);
        while (events.size() > MAX_EVENTS) events.remove(0);
        if (listener != null) listener.onEvents(incoming, replace);
    }

    /**
     * Attach to a session, replacing whatever was attached before.
     *
     * The emulator is built at the session's grid rather than the view's,
     * because the snapshot arrives before the view has measured itself and a
     * screen replayed into the wrong width then reflowed is two pictures drawn
     * over each other.
     */
    public void connect(Daemon daemon, Daemon.SessionInfo info, int transcriptRows) {
        if (session != null) session.finishIfRunning();
        this.daemon = daemon;
        this.info = info;
        this.muted = false;
        this.peers = 0;
        this.lastStatus = null;
        this.events.clear();

        socket = new MirrorSocket(daemon, this);
        session = new TerminalSession(socket, transcriptRows, this);
        session.mSessionName = info.name;
        session.applyRemoteSize(info.cols, info.rows);
        socket.connect(info.id, info.cols, info.rows, session);

        startForegroundSafely();
        updateOngoing();
    }

    /** Leave the session. It keeps running on the far side; this just stops watching. */
    public void disconnect() {
        if (session != null) session.finishIfRunning();
        session = null;
        socket = null;
        info = null;
        lastStatus = null;
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    private void startForegroundSafely() {
        try {
            startForeground(ONGOING_ID, ongoingNotification());
        } catch (Exception e) {
            // Android 12+ refuses a foreground start from the background. The
            // session still works; it is only the surviving-a-locked-screen part
            // that is lost, and saying nothing is better than crashing.
            android.util.Log.w("MirrorService", "could not go foreground: " + e.getMessage());
        }
    }

    // ------------------------------------------------------- notifications

    private PendingIntent openApp() {
        Intent intent = new Intent(this, MainActivity.class)
                .setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return PendingIntent.getActivity(this, 0, intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private Notification ongoingNotification() {
        String name = info == null ? "no session" : info.name;
        String detail = info == null ? "not attached"
                : (peers > 1 ? peers + " watching" : "watching") + "  ·  " + daemonLabel();
        return new Notification.Builder(this, CHANNEL_ONGOING)
                .setContentTitle(name)
                .setContentText(detail)
                .setSmallIcon(android.R.drawable.stat_notify_sync)
                .setContentIntent(openApp())
                .setOngoing(true)
                .setShowWhen(false)
                .build();
    }

    private String daemonLabel() {
        if (daemon == null) return "";
        return daemon.base().replaceFirst("^https?://", "");
    }

    private void updateOngoing() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager != null && session != null) manager.notify(ONGOING_ID, ongoingNotification());
    }

    /**
     * Alert on the transition into `awaiting-input`, never on the state itself.
     *
     * The daemon only emits `state` when the status actually changes, but a
     * reconnect replays the current one — so the last status is tracked here as
     * well. A phone that buzzes twice for one question is a phone that gets
     * muted.
     */
    private void maybeAlert(String status, String message) {
        boolean waiting = "awaiting-input".equals(status);
        boolean changed = !java.util.Objects.equals(status, lastStatus);
        lastStatus = status;
        if (!waiting || !changed || muted || info == null) return;

        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;
        Notification alert = new Notification.Builder(this, CHANNEL_ALERTS)
                .setContentTitle(info.name + " needs you")
                .setContentText(message == null || message.isEmpty()
                        ? "The agent is waiting for an answer." : message)
                .setSmallIcon(android.R.drawable.stat_sys_warning)
                .setContentIntent(openApp())
                .setAutoCancel(true)
                .setCategory(Notification.CATEGORY_MESSAGE)
                .build();
        manager.notify(ALERT_ID, alert);
    }

    // ------------------------------------------------------ MirrorSocket.Events

    @Override
    public void onHello(String sessionName, int cols, int rows) {
        updateOngoing();
        if (listener != null) listener.onHello(sessionName, cols, rows);
    }

    @Override
    public void onResized(int cols, int rows) {
        if (listener != null) listener.onResized(cols, rows);
    }

    @Override
    public void onPeers(int count) {
        peers = count;
        updateOngoing();
        if (listener != null) listener.onPeers(count);
    }

    @Override
    public void onMuted(boolean value) {
        muted = value;
        if (listener != null) listener.onMuted(value);
    }

    @Override
    public void onState(String status, String message, boolean inferred, String unavailable) {
        maybeAlert(status, message);
        if (listener != null) listener.onState(status, message, inferred, unavailable);
    }

    @Override
    public void onRefused(String reason) {
        if (listener != null) listener.onRefused(reason);
    }

    @Override
    public void onClosed(String reason) {
        if (listener != null) listener.onClosed(reason);
    }

    // --------------------------------------------------- TerminalSessionClient

    @Override
    public void onTextChanged(@NonNull TerminalSession changedSession) {
        // Redrawing is the Activity's job and only matters when there is one.
        // The emulator has already taken the bytes either way, which is what
        // makes coming back to a locked phone show the current screen rather
        // than a replay.
        if (listener != null) listener.onScreenChanged();
    }

    @Override
    public void onTitleChanged(@NonNull TerminalSession changedSession) {
    }

    @Override
    public void onSessionFinished(@NonNull TerminalSession finishedSession) {
        if (listener != null) listener.onSessionFinished();
        disconnect();
    }

    @Override
    public void onCopyTextToClipboard(@NonNull TerminalSession session, String text) {
        android.content.ClipboardManager clipboard =
                (android.content.ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
        if (clipboard != null) clipboard.setPrimaryClip(android.content.ClipData.newPlainText("", text));
    }

    @Override
    public void onPasteTextFromClipboard(TerminalSession session) {
        android.content.ClipboardManager clipboard =
                (android.content.ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
        if (clipboard == null || clipboard.getPrimaryClip() == null) return;
        CharSequence text = clipboard.getPrimaryClip().getItemAt(0).coerceToText(this);
        if (text != null && this.session != null) this.session.write(text.toString());
    }

    @Override
    public void onBell(@NonNull TerminalSession session) {
    }

    @Override
    public void onColorsChanged(@NonNull TerminalSession session) {
    }

    @Override
    public void onTerminalCursorStateChange(boolean state) {
    }

    @Override
    public void setTerminalShellPid(@NonNull TerminalSession session, int pid) {
    }

    @Override
    public Integer getTerminalCursorStyle() {
        return null;
    }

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
}
