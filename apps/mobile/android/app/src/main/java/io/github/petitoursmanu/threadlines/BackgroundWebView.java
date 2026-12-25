package io.github.petitoursmanu.threadlines;

import android.content.Context;
import android.util.AttributeSet;
import android.view.View;
import com.getcapacitor.CapacitorWebView;

/**
 * The app's WebView. When the app leaves the screen, Chromium freezes a page
 * whose window is hidden: its timers and its socket handlers stop, so no
 * alert could fire until the app came back. While the background connection
 * is on (KeepAliveService), this view keeps telling Chromium its window is
 * shown, so the page keeps running. The page learns the app is in the
 * background from the App plugin's state instead.
 */
public class BackgroundWebView extends CapacitorWebView {

    /** Set by KeepAliveService while it runs. */
    static volatile boolean keepRunningInBackground = false;

    public BackgroundWebView(Context context, AttributeSet attrs) {
        super(context, attrs);
    }

    @Override
    protected void onWindowVisibilityChanged(int visibility) {
        if (keepRunningInBackground && visibility != View.VISIBLE) {
            super.onWindowVisibilityChanged(View.VISIBLE);
            return;
        }
        super.onWindowVisibilityChanged(visibility);
    }
}
