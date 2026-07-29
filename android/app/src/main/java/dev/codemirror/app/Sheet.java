package dev.codemirror.app;

import android.app.Activity;
import android.graphics.Typeface;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.LayoutInflater;
import android.view.View;
import android.view.ViewGroup;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

import com.google.android.material.bottomsheet.BottomSheetDialog;

/**
 * A bottom sheet, built by the caller a row at a time.
 *
 * Sheets rather than dialogs for anything with a list in it: they open from the
 * bottom where the thumb already is, dismiss with a flick rather than a hunt for
 * a cancel button, and do not shove the screen they came from off-centre.
 *
 * There is no adapter and no layout file per sheet on purpose — every sheet here
 * is a handful of rows built from live state, and a RecyclerView for six items
 * is more machinery than the thing it displays.
 */
public final class Sheet {

    private final Activity activity;
    private final BottomSheetDialog dialog;
    private final LinearLayout body;

    public Sheet(Activity activity, String title) {
        this.activity = activity;
        dialog = new BottomSheetDialog(activity);
        View view = LayoutInflater.from(activity).inflate(R.layout.sheet, null);
        ((TextView) view.findViewById(R.id.sheetTitle)).setText(title);
        body = view.findViewById(R.id.sheetBody);
        dialog.setContentView(view);
    }

    public void show() {
        dialog.show();
    }

    public void dismiss() {
        dialog.dismiss();
    }

    public LinearLayout body() {
        return body;
    }

    /** A row: a line, a quieter line under it, and something to tap. */
    public Sheet row(String title, String subtitle, boolean selected, Runnable onTap) {
        return row(title, subtitle, selected, onTap, null, null);
    }

    /**
     * A row with a trailing action — editing a server, ending a session.
     *
     * The trailing tap must not also fire the row's: they are opposite
     * intentions, and on a phone they are four millimetres apart.
     */
    public Sheet row(String title, String subtitle, boolean selected, Runnable onTap,
                     String trailing, Runnable onTrailing) {
        LinearLayout row = new LinearLayout(activity);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setBackground(activity.getDrawable(selected ? R.drawable.bg_row_on : R.drawable.bg_row));
        row.setPadding(px(14), px(12), px(6), px(12));

        LinearLayout text = new LinearLayout(activity);
        text.setOrientation(LinearLayout.VERTICAL);
        text.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        TextView head = new TextView(activity);
        head.setText(title);
        head.setTextColor(activity.getColor(selected ? R.color.accent_text : R.color.fg));
        head.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        text.addView(head);

        if (subtitle != null && !subtitle.isEmpty()) {
            TextView sub = new TextView(activity);
            sub.setText(subtitle);
            sub.setTextColor(activity.getColor(R.color.dim));
            sub.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            sub.setSingleLine(true);
            sub.setEllipsize(android.text.TextUtils.TruncateAt.MIDDLE);
            sub.setPadding(0, px(2), 0, 0);
            text.addView(sub);
        }
        row.addView(text);

        if (onTap != null) row.setOnClickListener(v -> onTap.run());

        if (trailing != null) {
            TextView action = new TextView(activity);
            action.setText(trailing);
            action.setTextColor(activity.getColor(R.color.dim));
            action.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
            action.setBackground(activity.getDrawable(R.drawable.bg_header_button));
            action.setGravity(Gravity.CENTER);
            action.setPadding(px(11), px(9), px(11), px(9));
            action.setClickable(true);
            action.setOnClickListener(v -> onTrailing.run());
            row.addView(action);
        }

        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.setMargins(0, 0, 0, px(2));
        body.addView(row, params);
        return this;
    }

    /** A section heading. Quiet, small, spaced — a label, not a title. */
    public Sheet label(String text) {
        TextView view = new TextView(activity);
        // Locale.ROOT: on a Turkish phone the default rules uppercase i to İ.
        view.setText(text.toUpperCase(java.util.Locale.ROOT));
        view.setTextColor(activity.getColor(R.color.dim));
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        view.setLetterSpacing(0.08f);
        view.setPadding(px(14), px(16), 0, px(6));
        body.addView(view);
        return this;
    }

    public Sheet text(String text) {
        TextView view = new TextView(activity);
        view.setText(text);
        view.setTextColor(activity.getColor(R.color.dim));
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        view.setPadding(px(14), px(4), px(14), px(8));
        body.addView(view);
        return this;
    }

    /** A row of pills — runners, psmux targets, theme choice. */
    public LinearLayout chipRow() {
        LinearLayout row = new LinearLayout(activity);
        row.setOrientation(LinearLayout.HORIZONTAL);
        android.widget.HorizontalScrollView scroller = new android.widget.HorizontalScrollView(activity);
        scroller.setHorizontalScrollBarEnabled(false);
        scroller.setPadding(px(14), 0, 0, px(4));
        scroller.addView(row);
        body.addView(scroller);
        return row;
    }

    public TextView chip(LinearLayout row, String text, boolean selected, Runnable onTap) {
        TextView chip = new TextView(activity);
        chip.setText(text);
        chip.setTextColor(activity.getColor(selected ? R.color.accent_text : R.color.fg));
        chip.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        chip.setBackground(activity.getDrawable(selected ? R.drawable.bg_chip_on : R.drawable.bg_chip));
        chip.setPadding(px(16), px(9), px(16), px(9));
        chip.setClickable(true);
        chip.setOnClickListener(v -> onTap.run());
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.setMargins(0, 0, px(8), px(6));
        row.addView(chip, params);
        return chip;
    }

    /**
     * A counter: − value + .
     *
     * Better than a row of preset chips for anything with a natural step. The
     * value re-reads itself after each tap rather than being pushed in, so the
     * caller only has to say what one step does — and the terminal behind the
     * sheet re-lays out as you go, which makes this a live preview.
     */
    public Sheet stepper(java.util.function.Supplier<String> value, Runnable onMinus, Runnable onPlus) {
        LinearLayout row = new LinearLayout(activity);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(px(14), px(6), px(14), px(6));

        TextView display = new TextView(activity);
        display.setTextColor(activity.getColor(R.color.fg));
        display.setTextSize(TypedValue.COMPLEX_UNIT_SP, 22);
        display.setTypeface(null, Typeface.BOLD);
        display.setGravity(Gravity.CENTER);
        display.setText(value.get());

        TextView minus = stepButton("−", () -> {
            onMinus.run();
            display.setText(value.get());
        });
        TextView plus = stepButton("+", () -> {
            onPlus.run();
            display.setText(value.get());
        });

        row.addView(minus);
        row.addView(display, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        row.addView(plus);
        body.addView(row);
        return this;
    }

    private TextView stepButton(String label, Runnable onTap) {
        TextView button = new TextView(activity);
        button.setText(label);
        button.setTextColor(activity.getColor(R.color.fg));
        button.setTextSize(TypedValue.COMPLEX_UNIT_SP, 22);
        button.setBackground(activity.getDrawable(R.drawable.bg_header_button));
        button.setGravity(Gravity.CENTER);
        button.setWidth(px(52));
        button.setHeight(px(52));
        button.setClickable(true);
        button.setOnClickListener(v -> onTap.run());
        return button;
    }

    /**
     * A text field.
     *
     * VISIBLE_PASSWORD everywhere, for the same reason the terminal uses it: a
     * hostname, a session name and a Windows path are all things autocorrect can
     * only damage.
     */
    public EditText field(String hint, String value) {
        EditText field = new EditText(activity);
        field.setHint(hint);
        field.setText(value);
        field.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD);
        field.setTextColor(activity.getColor(R.color.fg));
        field.setHintTextColor(activity.getColor(R.color.dim));
        field.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        field.setBackground(activity.getDrawable(R.drawable.bg_field));
        field.setPadding(px(14), px(12), px(14), px(12));
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.setMargins(0, 0, 0, px(8));
        body.addView(field, params);
        return field;
    }

    /** The sheet's commit button: full width, at the bottom, unmissable. */
    public Sheet primary(String text, Runnable onTap) {
        TextView button = new TextView(activity);
        button.setText(text);
        button.setTextColor(activity.getColor(R.color.panel));
        button.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        button.setTypeface(null, Typeface.BOLD);
        button.setBackground(activity.getDrawable(R.drawable.bg_fab));
        button.setGravity(Gravity.CENTER);
        button.setPadding(0, px(15), 0, px(15));
        button.setClickable(true);
        button.setOnClickListener(v -> onTap.run());
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.setMargins(0, px(12), 0, px(4));
        body.addView(button, params);
        return this;
    }

    /** A destructive row: same shape as the others, only the colour differs. */
    public Sheet danger(String text, Runnable onTap) {
        TextView button = new TextView(activity);
        button.setText(text);
        button.setTextColor(activity.getColor(R.color.danger));
        button.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        button.setBackground(activity.getDrawable(R.drawable.bg_row));
        button.setGravity(Gravity.CENTER_VERTICAL);
        button.setPadding(px(14), px(14), px(14), px(14));
        button.setClickable(true);
        button.setOnClickListener(v -> onTap.run());
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.setMargins(0, px(6), 0, 0);
        body.addView(button, params);
        return this;
    }

    private int px(int dp) {
        return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, dp,
                activity.getResources().getDisplayMetrics());
    }
}
