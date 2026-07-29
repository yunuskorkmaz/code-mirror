package com.termux.terminal;

import android.annotation.SuppressLint;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;

import java.nio.charset.StandardCharsets;
import java.util.UUID;

/**
 * A terminal session whose terminal is somewhere else.
 * <p>
 * MODIFIED from Termux (Apache 2.0). Upstream this class forks a process and
 * owns the master side of a pty through JNI; here the pty belongs to a
 * code-mirror daemon on another machine and everything reaches it over a
 * WebSocket. Nothing else about the emulator changes — the bytes are the same
 * bytes — so the class keeps its name and package and {@link TerminalView} did
 * not have to be touched.
 * <p>
 * The network lives behind {@link Transport} so this module still knows nothing
 * about sockets, JSON or HTTP. It is handed bytes and hands bytes back.
 */
public final class TerminalSession extends TerminalOutput {

    /** How this session reaches the terminal it is displaying. */
    public interface Transport {
        /** User input, on its way to the daemon's pty. */
        void write(byte[] data, int offset, int count);

        /**
         * "This is the grid I would like when I am the one being used."
         * <p>
         * A report, not an instruction: the daemon owns the size policy and may
         * answer with a different grid, or none. See {@link #applyRemoteSize}.
         */
        void resize(int columns, int rows);

        /** Hang up. The session on the far side keeps running. */
        void close();
    }

    private static final int MSG_NEW_INPUT = 1;
    private static final int MSG_REMOTE_EXITED = 4;

    public final String mHandle = UUID.randomUUID().toString();

    TerminalEmulator mEmulator;

    /** Written from the WebSocket thread, drained on the main thread. */
    final ByteQueue mRemoteToTerminalIOQueue = new ByteQueue(256 * 1024);
    /** Buffer to translate code points into utf8 before writing to the transport. */
    private final byte[] mUtf8InputBuffer = new byte[5];

    TerminalSessionClient mClient;

    private final Transport mTransport;
    private final Integer mTranscriptRows;

    /** Set by the application for user identification of session, not by terminal. */
    public String mSessionName;

    /**
     * Output that arrived before the view knew its own size.
     * <p>
     * The emulator does not exist until the first {@link #updateSize} call, and
     * a snapshot can beat it: the daemon sends the whole screen the moment the
     * socket opens, which is well before the first layout pass. Dropping it
     * would leave a blank terminal until the next repaint — on an idle agent
     * session, forever.
     */
    private byte[] mPending = new byte[0];

    private boolean mConnected = true;
    private int mExitStatus;

    /**
     * The cell size the view last measured. Kept here because the emulator's own
     * copy is private, and a remote resize has to preserve it: the grid changes,
     * the font does not.
     */
    private int mCellWidthPixels = 1;
    private int mCellHeightPixels = 1;

    /** The last geometry this client reported — what it can show, not what it has. */
    private int mReportedColumns;
    private int mReportedRows;

    /** The session's own grid, as last stated by the daemon. */
    private int mRemoteColumns;
    private int mRemoteRows;

    final Handler mMainThreadHandler = new MainThreadHandler(Looper.getMainLooper());

    public TerminalSession(Transport transport, Integer transcriptRows, TerminalSessionClient client) {
        this.mTransport = transport;
        this.mTranscriptRows = transcriptRows;
        this.mClient = client;
    }

    public void updateTerminalSessionClient(TerminalSessionClient client) {
        mClient = client;
        if (mEmulator != null) mEmulator.updateTerminalSessionClient(client);
    }

    /**
     * The view's geometry changed.
     * <p>
     * Upstream this resizes the pty directly. Here it only *reports* — the
     * daemon decides, because it is mirroring one terminal to several clients
     * and cannot let each of them reshape it. Under the default `latest` policy
     * the answer is almost always yes, and it arrives as {@link
     * #applyRemoteSize}.
     */
    public void updateSize(int columns, int rows, int cellWidthPixels, int cellHeightPixels) {
        mCellWidthPixels = cellWidthPixels;
        mCellHeightPixels = cellHeightPixels;
        mReportedColumns = columns;
        mReportedRows = rows;
        if (mEmulator == null) {
            // Build it at the session's grid if the daemon has already said what
            // that is. `hello` arrives before the snapshot, but both can arrive
            // before the view has measured itself — and a snapshot replayed into
            // the wrong width and then reflowed is what produces two screens
            // drawn over each other.
            int cols = mRemoteColumns > 0 ? mRemoteColumns : columns;
            int termRows = mRemoteRows > 0 ? mRemoteRows : rows;
            mEmulator = new TerminalEmulator(this, cols, termRows, cellWidthPixels, cellHeightPixels, mTranscriptRows, mClient);
            flushPending();
        }
        // Deliberately NOT resizing the emulator to what this view can show.
        //
        // The emulator must always be the shape of the *session*, because that is
        // the shape the program on the far side is drawing for. Reshaping it here
        // and then having `resized` reshape it back is two reflows of the same
        // screen per layout pass, and what that looks like is a TUI drawn twice
        // over itself — a spinner in two places, a status bar halfway up. Only
        // applyRemoteSize() changes the grid.
        mTransport.resize(columns, rows);
    }

    /** The grid this client last said it could show. Not the session's grid. */
    public int getReportedColumns() {
        return mReportedColumns;
    }

    public int getReportedRows() {
        return mReportedRows;
    }

    /**
     * The grid the daemon actually chose, from a `resized` frame.
     * <p>
     * This must win over the view's own measurement. An agent finishes each
     * frame by moving the cursor to an absolute row — `ESC[38;9H` for a 40-row
     * session — so an emulator that is shorter than the session clamps that move
     * to its own last row and the caret ends up somewhere other than the input
     * box. Render every row the session has; never fewer.
     */
    public boolean applyRemoteSize(int columns, int rows) {
        if (columns <= 0 || rows <= 0) return false;
        // Remembered even with no emulator yet, so that whichever comes first —
        // the daemon's answer or the view's first layout — the emulator is born
        // the right shape.
        mRemoteColumns = columns;
        mRemoteRows = rows;
        if (mEmulator == null) return false;
        if (mEmulator.mColumns == columns && mEmulator.mRows == rows) return false;
        mEmulator.resize(columns, rows, mCellWidthPixels, mCellHeightPixels);
        notifyScreenUpdate();
        return true;
    }

    /** Bytes from the daemon: raw pty output, or the snapshot that opens a session. */
    public void onRemoteData(byte[] data, int length) {
        if (length <= 0) return;
        mRemoteToTerminalIOQueue.write(data, 0, length);
        mMainThreadHandler.sendEmptyMessage(MSG_NEW_INPUT);
    }

    /** The far side's program exited. The socket may still be open. */
    public void onRemoteExit(int exitCode) {
        mMainThreadHandler.sendMessage(mMainThreadHandler.obtainMessage(MSG_REMOTE_EXITED, exitCode));
    }

    private void flushPending() {
        if (mPending.length == 0) return;
        mEmulator.append(mPending, mPending.length);
        mPending = new byte[0];
        notifyScreenUpdate();
    }

    /** Write data to the far side's pty. */
    @Override
    public void write(byte[] data, int offset, int count) {
        if (mConnected) mTransport.write(data, offset, count);
    }

    /** Write the Unicode code point to the terminal encoded in UTF-8. */
    public void writeCodePoint(boolean prependEscape, int codePoint) {
        if (codePoint > 1114111 || (codePoint >= 0xD800 && codePoint <= 0xDFFF)) {
            // 1114111 (= 2**16 + 1024**2 - 1) is the highest code point, [0xD800,0xDFFF] is the surrogate range.
            throw new IllegalArgumentException("Invalid code point: " + codePoint);
        }

        int bufferPosition = 0;
        if (prependEscape) mUtf8InputBuffer[bufferPosition++] = 27;

        if (codePoint <= /* 7 bits */0b1111111) {
            mUtf8InputBuffer[bufferPosition++] = (byte) codePoint;
        } else if (codePoint <= /* 11 bits */0b11111111111) {
            /* 110xxxxx leading byte with leading 5 bits */
            mUtf8InputBuffer[bufferPosition++] = (byte) (0b11000000 | (codePoint >> 6));
            /* 10xxxxxx continuation byte with following 6 bits */
            mUtf8InputBuffer[bufferPosition++] = (byte) (0b10000000 | (codePoint & 0b111111));
        } else if (codePoint <= /* 16 bits */0b1111111111111111) {
            /* 1110xxxx leading byte with leading 4 bits */
            mUtf8InputBuffer[bufferPosition++] = (byte) (0b11100000 | (codePoint >> 12));
            /* 10xxxxxx continuation byte with following 6 bits */
            mUtf8InputBuffer[bufferPosition++] = (byte) (0b10000000 | ((codePoint >> 6) & 0b111111));
            /* 10xxxxxx continuation byte with following 6 bits */
            mUtf8InputBuffer[bufferPosition++] = (byte) (0b10000000 | (codePoint & 0b111111));
        } else { /* We have checked codePoint <= 1114111 above, so we have max 21 bits = 0b111111111111111111111 */
            /* 11110xxx leading byte with leading 3 bits */
            mUtf8InputBuffer[bufferPosition++] = (byte) (0b11110000 | (codePoint >> 18));
            /* 10xxxxxx continuation byte with following 6 bits */
            mUtf8InputBuffer[bufferPosition++] = (byte) (0b10000000 | ((codePoint >> 12) & 0b111111));
            /* 10xxxxxx continuation byte with following 6 bits */
            mUtf8InputBuffer[bufferPosition++] = (byte) (0b10000000 | ((codePoint >> 6) & 0b111111));
            /* 10xxxxxx continuation byte with following 6 bits */
            mUtf8InputBuffer[bufferPosition++] = (byte) (0b10000000 | (codePoint & 0b111111));
        }
        write(mUtf8InputBuffer, 0, bufferPosition);
    }

    public TerminalEmulator getEmulator() {
        return mEmulator;
    }

    /** Notify the {@link #mClient} that the screen has changed. */
    protected void notifyScreenUpdate() {
        mClient.onTextChanged(this);
    }

    public void reset() {
        if (mEmulator == null) return;
        mEmulator.reset();
        notifyScreenUpdate();
    }

    /**
     * Leave the session.
     * <p>
     * Upstream this sends SIGKILL to a child process. Here it closes a socket
     * and nothing else: the session outlives every client, which is the entire
     * point of the daemon. Ending it for real is a DELETE on the API, not a
     * disconnect.
     */
    public void finishIfRunning() {
        if (!mConnected) return;
        mConnected = false;
        mTransport.close();
    }

    @Override
    public void titleChanged(String oldTitle, String newTitle) {
        mClient.onTitleChanged(this);
    }

    /** The terminal title as set through escape sequences or null if none set. */
    public String getTitle() {
        return (mEmulator == null) ? null : mEmulator.getTitle();
    }

    public synchronized boolean isRunning() {
        return mConnected;
    }

    /** Only valid if not {@link #isRunning()}. */
    public synchronized int getExitStatus() {
        return mExitStatus;
    }

    @Override
    public void onCopyTextToClipboard(String text) {
        mClient.onCopyTextToClipboard(this, text);
    }

    @Override
    public void onPasteTextFromClipboard() {
        mClient.onPasteTextFromClipboard(this);
    }

    @Override
    public void onBell() {
        mClient.onBell(this);
    }

    @Override
    public void onColorsChanged() {
        mClient.onColorsChanged(this);
    }

    @SuppressLint("HandlerLeak")
    class MainThreadHandler extends Handler {

        final byte[] mReceiveBuffer = new byte[256 * 1024];

        MainThreadHandler(Looper looper) {
            super(looper);
        }

        @Override
        public void handleMessage(Message msg) {
            int bytesRead = mRemoteToTerminalIOQueue.read(mReceiveBuffer, false);
            if (bytesRead > 0) {
                if (mEmulator == null) {
                    // Hold it until the view has measured itself; see mPending.
                    byte[] grown = new byte[mPending.length + bytesRead];
                    System.arraycopy(mPending, 0, grown, 0, mPending.length);
                    System.arraycopy(mReceiveBuffer, 0, grown, mPending.length, bytesRead);
                    mPending = grown;
                } else {
                    mEmulator.append(mReceiveBuffer, bytesRead);
                    notifyScreenUpdate();
                }
            }

            if (msg.what == MSG_REMOTE_EXITED) {
                int exitCode = (Integer) msg.obj;
                synchronized (TerminalSession.this) {
                    mConnected = false;
                    mExitStatus = exitCode;
                }
                mRemoteToTerminalIOQueue.close();

                String exitDescription = "\r\n[Session exited";
                if (exitCode > 0) exitDescription += " (code " + exitCode + ")";
                else if (exitCode < 0) exitDescription += " (signal " + (-exitCode) + ")";
                exitDescription += "]";

                byte[] bytesToWrite = exitDescription.getBytes(StandardCharsets.UTF_8);
                if (mEmulator != null) {
                    mEmulator.append(bytesToWrite, bytesToWrite.length);
                    notifyScreenUpdate();
                }

                mClient.onSessionFinished(TerminalSession.this);
            }
        }
    }
}
